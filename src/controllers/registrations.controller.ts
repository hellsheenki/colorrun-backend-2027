import { Request, Response } from "express";
import prisma from "../utils/prisma";
import { getSystemConfig } from "../utils/configCache";
import { getPricing } from "../services/pricing.service";
import { generateRegistrationCode } from "../utils/generateCode";
import { confirmRegistration, agreeTerms } from "../services/registration.service";
import { generateBibImage } from "../services/bib-generator.service";
import { sendRegistrationEmail } from "../services/email.service";
import { getBibPrefix } from "../services/bib.service";
import { checkTierQuota } from "../services/quota.service";
import { REG_INCLUDE, flattenRegistration } from "../utils/registrationView";

/* ================= REGISTER ================= */
export async function createRegistration(req: Request, res: Response) {
  try {
    // --- ðŸš¨ STEP 0: SULTAN TIME GUARD (GEMBOK REALTIME) ---
    const config = await getSystemConfig();
    if (!config) return res.status(500).json({ message: "System configuration missing" });

    const now = new Date();
    const earlyBirdEnd = new Date(config.earlyBirdEnd);
    const presaleStart = new Date(config.presaleStart);
    const presaleEnd = new Date(config.presaleEnd);
    const normalStart = new Date(config.normalStart);
    const normalEnd = new Date(config.normalEnd);

    // A. Cek Tutup Total
    if (now > normalEnd) {
      return res.status(403).json({ 
        message: "EVENT_ENDED", 
        error: "Pendaftaran Djoeang Color Run 2027 resmi ditutup. Sampai jumpa di 2027!" 
      });
    }

    // B. Cek Jeda Early Bird -> Presale
    if (now > earlyBirdEnd && now < presaleStart) {
      return res.status(403).json({ 
        message: "REGISTRATION_GAP", 
        error: "Early Bird sudah habis! Tunggu pendaftaran Presale dibuka sesuai jadwal." 
      });
    }

    // C. Cek Jeda Presale -> Normal
    if (now > presaleEnd && now < normalStart) {
      return res.status(403).json({ 
        message: "REGISTRATION_GAP", 
        error: "Presale sudah habis! Pendaftaran Normal Price akan segera dibuka." 
      });
    }

    // --- ðŸ“¦ STEP 1: AMBIL DATA DARI BODY ---
    const {
      email, full_name, nik, whatsapp, gender, address,
      shirt_size, category, date_of_birth, blood_type,
      medical_info, emergency_name, emergency_phone, emergency_relation,
    } = req.body;

    // Validasi Field Wajib (category TIDAK wajib — event ini kategori tunggal "Umum")
    if (!email || !full_name || !nik || !whatsapp || !gender || !address || !shirt_size) {
      return res.status(400).json({ message: "Field tidak lengkap" });
    }

    // --- ðŸ›¡ STEP 2: DOUBLE LOCK SECURITY (CEK NIK & EMAIL) ---
    const existingUser = await prisma.registration.findFirst({
      where: {
        status: { not: "CANCELLED" },
        participant: { OR: [{ nik: nik }, { email: email }] },
      },
      select: { participant: { select: { nik: true } } },
    });

    if (existingUser) {
      const isNikMatch = existingUser.participant.nik === nik;
      return res.status(409).json({ 
        message: isNikMatch ? "NIK_ALREADY_USED" : "EMAIL_ALREADY_USED",
        error: isNikMatch ? "NIK ini sudah terdaftar." : "Email ini sudah digunakan." 
      });
    }

    // --- ðŸ’° STEP 3: PRICING & NORMALISASI ---
    // Event ini kategori TUNGGAL: semua peserta = "Umum" (abaikan input apa pun).
    const normalizedCategory = "Umum";
    const normalizedShirtSize = shirt_size.toUpperCase();
    const pricing = await getPricing();

    // Kuota per tier dari dashboard admin (0 = unlimited).
    if (!(await checkTierQuota(pricing.priceCategory, config))) {
      return res.status(403).json({
        message: "QUOTA_FULL",
        error: "Kuota pendaftaran fase ini sudah penuh. Pantau Instagram kami untuk info selanjutnya!",
      });
    }

    // --- ðŸ’¾ STEP 4: SIMPAN KE DATABASE ---
    const registration = await prisma.registration.create({
      data: {
        registrationCode: generateRegistrationCode(),
        shirtSize: normalizedShirtSize as any,
        category: normalizedCategory as any,
        priceCategory: pricing.priceCategory,
        priceAmount: pricing.priceAmount,
        status: "DRAFT",
        // Identitas peserta -> tabel Participant (relasi nested create).
        participant: {
          create: {
            email,
            fullName: full_name,
            nik,
            whatsapp,
            gender,
            address,
            dateOfBirth: date_of_birth ? new Date(date_of_birth) : null,
            bloodType: blood_type ?? null,
            medicalInfo: medical_info ?? null,
            emergencyName: emergency_name ?? null,
            emergencyPhone: emergency_phone ?? null,
            emergencyRelation: emergency_relation ?? null,
          },
        },
      },
    });

    res.status(201).json({ registration_code: registration.registrationCode });
  } catch (err: any) {
    console.error("ERROR_CREATE_REGISTRATION:", err.message);
    if (err.message === "REGISTRATION_CLOSED") {
      return res.status(403).json({ message: "REGISTRATION_CLOSED", error: "Pendaftaran sedang tidak dibuka." });
    }
    res.status(500).json({ message: "Server lagi sibuk, coba lagi sebentar ya." });
  }
}

/* ================= UPDATE REGISTRATION (PATCH) ================= */
export async function updateRegistration(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    const {
      email,
      full_name,
      nik,
      whatsapp,
      gender,
      address,
      shirt_size,
      category,
      date_of_birth,
      blood_type, // Ini variabel yang bener (snake_case)
      medical_info, // Ini variabel yang bener (snake_case)
      emergency_name,
      emergency_phone,
      emergency_relation,
    } = req.body;

    // 1. Cek apakah data ada
    const existing = await prisma.registration.findUnique({
      where: { registrationCode: code },
      include: { participant: { select: { nik: true, email: true } } },
    });

    if (!existing) return res.status(404).json({ message: "Pendaftaran tidak ditemukan" });
    if (existing.status === "PAID") return res.status(400).json({ message: "Data sudah lunas tidak bisa diedit" });

    // Ganti NIK/email tetap harus unik (sama seperti saat daftar baru).
    if ((nik && nik !== existing.participant.nik) || (email && email !== existing.participant.email)) {
      const clash = await prisma.registration.findFirst({
        where: {
          id: { not: existing.id },
          status: { not: "CANCELLED" },
          participant: { OR: [...(nik ? [{ nik }] : []), ...(email ? [{ email }] : [])] },
        },
        select: { participant: { select: { nik: true } } },
      });
      if (clash) {
        const isNikMatch = !!nik && clash.participant.nik === nik;
        return res.status(409).json({
          message: isNikMatch ? "NIK_ALREADY_USED" : "EMAIL_ALREADY_USED",
          error: isNikMatch ? "NIK ini sudah terdaftar." : "Email ini sudah digunakan.",
        });
      }
    }

    // 2. Normalisasi
    const normalizedCategory = category ? category.charAt(0).toUpperCase() + category.slice(1).toLowerCase() : undefined;
    const normalizedShirtSize = shirt_size ? shirt_size.toUpperCase() : undefined;

    // 3. Update ke Prisma. Field entri event di Registration; identitas peserta
    //    di-update lewat relasi nested ke Participant.
    const updated = await prisma.registration.update({
      where: { registrationCode: code },
      data: {
        shirtSize: normalizedShirtSize as any,
        category: normalizedCategory as any,
        participant: {
          update: {
            email,
            fullName: full_name,
            nik,
            whatsapp,
            gender,
            address,
            dateOfBirth: date_of_birth ? new Date(date_of_birth) : undefined,
            bloodType: blood_type, // Dipetakan ke kolom DB: bloodType
            medicalInfo: medical_info, // Dipetakan ke kolom DB: medicalInfo
            emergencyName: emergency_name,
            emergencyPhone: emergency_phone,
            emergencyRelation: emergency_relation,
          },
        },
      },
    });

    res.json({
      message: "Data berhasil diperbarui",
      registration_code: updated.registrationCode
    });
  } catch (err: any) {
    console.error("ERROR_UPDATE_REGISTRATION:", err.message);
    res.status(500).json({ message: "Internal server error" });
  }
}

/* ================= CONFIRM ================= */
export async function confirm(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    const result = await confirmRegistration(code);
    res.json({ status: result.status });
  } catch (err: any) {
    res.status(400).json({ message: err.message });
  }
}

/* ================= AGREE TERMS ================= */
export async function agree(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    const result = await agreeTerms(code);
    res.json({ status: result.status });
  } catch (err: any) {
    res.status(400).json({ message: err.message });
  }
}

/* ================= SET STATUS (SINKRON PER HALAMAN) ================= */
// Dipakai tombol navigasi (Kembali / Lanjut) di flow pendaftaran supaya
// status di DB mengikuti halaman yang sedang dibuka user. Data input TIDAK
// diubah â€” cuma field status. Tidak boleh menurunkan status yang sudah PAID.
export async function setStatus(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    const { status } = req.body;

    // Hanya izinkan status "langkah" di flow, bukan sembarang status.
    const allowed = ["CONFIRMED", "AGREED_TERMS", "BIB_ASSIGNED"];
    if (!allowed.includes(status)) {
      return res.status(400).json({ message: "Status tidak valid" });
    }

    const reg = await prisma.registration.findUnique({
      where: { registrationCode: code },
      select: { status: true, racePack: { select: { bibNumber: true } } },
    });
    if (!reg) return res.status(404).json({ message: "Data tidak ditemukan" });

    // Yang sudah lunas jangan diutak-atik.
    if (reg.status === "PAID") {
      return res.status(400).json({ message: "Pendaftaran sudah lunas" });
    }

    // Jangan tandai BIB_ASSIGNED kalau nomor BIB-nya memang belum ada.
    if (status === "BIB_ASSIGNED" && !reg.racePack?.bibNumber) {
      return res.status(400).json({ message: "BIB belum di-generate" });
    }

    await prisma.registration.update({
      where: { registrationCode: code },
      data: { status },
    });

    return res.json({ status });
  } catch (err) {
    return res.status(500).json({ message: "Internal server error" });
  }
}

/* ================= GET DETAIL ================= */
// Field publik yang boleh dikirim (hasil flatten Registration+Participant+RacePack).
const PUBLIC_DETAIL_FIELDS = [
  "registrationCode", "status",
  "email", "fullName", "nik", "whatsapp", "gender", "address",
  "dateOfBirth", "bloodType", "medicalInfo",
  "emergencyName", "emergencyPhone", "emergencyRelation",
  "shirtSize", "category", "priceCategory", "priceAmount", "couponCode",
  "bibNumber", "bibName", "paidAt",
] as const;

export async function getRegistrationDetail(req: Request, res: Response) {
  try {
    const code = req.params.code as string;

    // Endpoint ini publik (cukup pakai kode), jadi JANGAN kirim seluruh row.
    // Data pribadi lengkap cuma dikirim selama pendaftaran belum lunas
    // (dibutuhkan halaman konfirmasi). Setelah PAID cukup data untuk BIB.
    const raw = await prisma.registration.findUnique({
      where: { registrationCode: code },
      include: REG_INCLUDE,
    });

    if (!raw) {
      return res.status(404).json({ message: "Data tidak ditemukan" });
    }

    const flat = flattenRegistration(raw);
    const registration: any = {};
    for (const k of PUBLIC_DETAIL_FIELDS) registration[k] = flat[k];

    if (registration.status === "PAID") {
      const { nik, address, whatsapp, dateOfBirth, bloodType, medicalInfo,
        emergencyName, emergencyPhone, emergencyRelation, ...safe } = registration;
      return res.json(safe);
    }

    res.json(registration);
  } catch (err) {
    res.status(500).json({ message: "Internal server error" });
  }
}

/* ================= BIB CHECK ================= */
export async function checkBib(req: Request, res: Response) {
  try {
    const bib = Number(req.query.number);

    if (!bib || !/^\d{4}$/.test(String(bib))) {
      return res.status(400).json({ message: "BIB harus 4 digit" });
    }

    const used = await prisma.racePack.findFirst({
      where: { bibNumber: bib },
    });

    res.json({ available: !used });
  } catch (err) {
    res.status(500).json({ message: "Internal server error" });
  }
}

export async function setBib(req: Request, res: Response) {
  try {
    const code = req.params.code as string;

    const registration = await prisma.registration.findUnique({
      where: { registrationCode: code },
      include: {
        participant: { select: { fullName: true, gender: true } },
        racePack: true,
      },
    });

    if (!registration) return res.status(404).json({ message: "Data tidak ditemukan" });

    const allowedStatus = ["AGREED_TERMS", "BIB_ASSIGNED"];
    if (!allowedStatus.includes(registration.status)) {
      return res.status(400).json({ message: "Belum setujui syarat" });
    }

    // --- NAMA DADA (BIB NAME) ---
    // Nama yang tercetak di BIB, diinput user (seperti web Night Run & Color Run).
    // Sanitasi: huruf/angka/spasi saja, UPPERCASE, maks 15 karakter.
    // Kalau user tidak mengisi -> fallback ke nama depan (perilaku aman lama).
    const rawBibName = typeof req.body?.bib_name === "string" ? req.body.bib_name : "";
    const fallbackName = (registration.participant.fullName || "").split(" ")[0].toUpperCase();
    const cleanBibName =
      rawBibName
        .toUpperCase()
        .replace(/[^A-Z0-9 ]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 15) || fallbackName;

    const currentBib = registration.racePack?.bibNumber ?? null;
    if (currentBib && registration.status === "BIB_ASSIGNED") {
       // Nomor sudah ada. Tetap izinkan user MENGUBAH nama dada (mis. balik dari
       // halaman berikutnya) tanpa menggeser nomor BIB-nya.
       if (cleanBibName !== registration.racePack?.bibName) {
         await prisma.racePack.update({
           where: { registrationId: registration.id },
           data: { bibName: cleanBibName },
         });
       }
       return res.json({
          message: "BIB sudah ada, lanjut bayar bro!",
          bibNumber: currentBib,
          bibName: cleanBibName,
       });
    }

    // --- LOGIC PREFIX COLOR RUN (KOMBINASI KATEGORI x GENDER) ---
    // Pelajar Cewek=1, Pelajar Cowok=2, Umum Cowok=3, Umum Cewek=4
    const prefix = getBibPrefix(registration.category, registration.participant.gender);
    const blockStart = Number(prefix + "001"); // 1001 / 2001 / 3001 / 4001
    const blockEnd = Number(prefix + "999");   // 1999 / 2999 / 3999 / 4999

    // --- GAP-FILLING + ANTI RACE-CONDITION ---
    // Dulu pakai "max + 1". Masalahnya kalau ada 1 nomor nyasar di ujung blok
    // (mis. sisa data lama / hasil inject), max+1 bisa tembus batas dan bikin
    // error "penuh" PALSU padahal masih banyak slot kosong.
    // Sekarang: ambil semua nomor yang sudah dipakai di blok gender ini, lalu
    // cari lubang (gap) pertama dari bawah. Robust + nomor bekas peserta yang
    // dihapus otomatis dipakai ulang.
    // bibNumber @unique -> kalau bentrok pas barengan (P2002), retry cari gap lagi.
    const MAX_RETRIES = 25;

    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      const used = await prisma.racePack.findMany({
        where: { bibNumber: { gte: blockStart, lte: blockEnd } },
        select: { bibNumber: true },
      });
      const usedSet = new Set(used.map((u) => u.bibNumber));

      let candidate = 0;
      for (let n = blockStart; n <= blockEnd; n++) {
        if (!usedSet.has(n)) { candidate = n; break; }
      }

      if (candidate === 0) {
        // Beneran penuh: 999 slot untuk kombinasi kategori+gender ini habis semua.
        return res.status(409).json({ message: "Slot BIB untuk kategori & gender ini sudah penuh" });
      }

      try {
        // Nomor BIB & nama dada disimpan di RacePack (dibuat kalau belum ada),
        // status registrasi naik ke BIB_ASSIGNED. racePack.bibNumber @unique ->
        // kalau bentrok barengan (P2002) -> retry cari gap berikutnya.
        await prisma.registration.update({
          where: { registrationCode: code },
          data: {
            status: "BIB_ASSIGNED",
            racePack: {
              upsert: {
                create: { bibNumber: candidate, bibName: cleanBibName },
                update: { bibNumber: candidate, bibName: cleanBibName },
              },
            },
          },
        });
        return res.json({
          message: "BIB Color Run berhasil di-generate otomatis",
          bibNumber: candidate,
          bibName: cleanBibName,
        });
      } catch (e: any) {
        // P2002 = nomor keburu diambil peserta lain. Ulang cari gap berikutnya.
        if (e?.code === "P2002") continue;
        throw e;
      }
    }

    return res.status(409).json({ message: "Server lagi ramai, coba lagi sebentar ya" });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Internal server error" });
  }
}

export const testSingleEmail = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    const raw = await prisma.registration.findFirst({
      where: { status: "PAID", participant: { email: email } },
      include: REG_INCLUDE,
    });

    if (!raw) {
      return res.status(404).json({ message: "Data pendaftar PAID tidak ditemukan" });
    }
    const registration = flattenRegistration(raw);

    // PERBAIKAN: Gunakan generateBibImage dan kirim registrationCode
    console.log(`â³ Generating BIB for test: ${registration.email}`);
    const bibBuffer = await generateBibImage(registration.registrationCode); 

    // Kirim Email via Resend
    await sendRegistrationEmail(
      registration.email,
      registration.fullName,
      String(registration.bibNumber),
      bibBuffer,
      registration.registrationCode
    );

    return res.json({ message: `âœ… Berhasil tes kirim ke ${email}` });
  } catch (error: any) {
    console.error("TEST_EMAIL_ERROR:", error.message);
    return res.status(500).json({ error: error.message });
  }
};

export async function deleteRegistration(req: Request, res: Response) {
  try {
    // Paksa code jadi string biar TS gak rewel
    const code = req.params.code as string;

    if (!code) {
      return res.status(400).json({ message: "Registration Code tidak valid" });
    }

    // 1. Cari data pendaftaran berdasarkan kode
    const registration = await prisma.registration.findUnique({
      where: { registrationCode: code },
      select: { participantId: true }
    });

    if (!registration) {
      return res.status(404).json({ message: "Data tidak ditemukan" });
    }

    // 2. Hapus Participant -> cascade otomatis ke Registration, RacePack, Payment
    // (semua FK onDelete: Cascade), jadi tidak ada data yatim yang tertinggal.
    await prisma.participant.delete({
      where: { id: registration.participantId }
    });

    return res.status(200).json({ 
      message: "Data pendaftaran & payment berhasil dibersihkan!" 
    });

  } catch (error: any) {
    console.error("DELETE_ERROR:", error);
    return res.status(500).json({ 
      message: "Gagal hapus data: " + error.message 
    });
  }
}

export async function bulkDeleteRegistrations(req: Request, res: Response) {
  try {
    const { codes } = req.body; 

    if (!Array.isArray(codes) || codes.length === 0) {
      return res.status(400).json({ message: "Pilih peserta dulu dong bro!" });
    }

    // Ambil participantId tiap registrasi, lalu hapus Participant-nya ->
    // cascade ke Registration + RacePack + Payment (tanpa data yatim).
    const regs = await prisma.registration.findMany({
      where: { registrationCode: { in: codes } },
      select: { participantId: true },
    });
    await prisma.participant.deleteMany({
      where: { id: { in: regs.map((r) => r.participantId) } },
    });

    res.json({ message: `${codes.length} Peserta berhasil dihapus sekaligus!` });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

// Cache ringan untuk hitungan PAID. Endpoint ini di-poll frontend
// tiap page load; tanpa cache, count() jalan tiap request = beban DB.
let paidCountCache = { value: 0, at: 0 };
const PAID_COUNT_TTL = 15_000; // 15 detik

export const getRegistrationStatus = async (req: Request, res: Response) => {
  try {
    const config = await getSystemConfig();
    if (!config) return res.status(404).json({ message: "CONFIG_NOT_FOUND" });

    const now = Date.now();
    if (now - paidCountCache.at >= PAID_COUNT_TTL) {
      paidCountCache = {
        value: await prisma.registration.count({ where: { status: "PAID" } }),
        at: now,
      };
    }

    return res.status(200).json({
      ...config,
      totalPaid: paidCountCache.value
    });
  } catch (error) {
    return res.status(500).json({ message: "SERVER_ERROR" });
  }
};