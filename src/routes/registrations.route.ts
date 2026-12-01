import { Router } from "express";
import prisma from "../utils/prisma";
import {
  createRegistration,
  updateRegistration, 
  confirm,
  agree,
  getRegistrationDetail,
  getRegistrationStatus,
  checkBib,
  setBib,
  setStatus,
} from "../controllers/registrations.controller";
import { generateBibImage } from "../services/bib-generator.service";
import { sendRegistrationEmail } from "../services/email.service";
import { applyCouponService } from "../services/coupon.service";
import { getPricing } from "../services/pricing.service";
import { generateNextBib, getBibPrefix } from "../services/bib.service";
import { rateLimit } from "../middlewares/rateLimit";
import { adminAuth } from "../middlewares/admin.middleware";
import { getSystemConfig, invalidateConfigCache } from "../utils/configCache";
import midtransClient from "midtrans-client";
import { getFinishUrl } from "../services/payment.service";

const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: process.env.MIDTRANS_SERVER_KEY as string,
  clientKey: process.env.MIDTRANS_CLIENT_KEY as string,
});

const router = Router();

// Limiter ketat untuk endpoint tulis publik yang rawan spam
// (bikin pendaftaran baru & set BIB).
const writeLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  message: "Tenang bro, jangan buru-buru. Tunggu sebentar lalu coba lagi.",
});

// Render gambar BIB itu berat (canvas). Batasi biar gak bisa dipakai nge-DoS.
const bibImageLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  message: "Terlalu sering unduh BIB, tunggu sebentar ya.",
});

// --- 1. MIDDLEWARE SATPAM MAINTENANCE ---
const checkMaintenance = async (req: any, res: any, next: any) => {
  try {
    const config = await getSystemConfig(); // pakai cache, jangan hit DB tiap daftar
    if (config?.maintenanceMode) {
      return res.status(503).json({ 
        message: config.maintenanceMsg || "Maaf bro, pendaftaran lagi tutup sementara!" 
      });
    }
    next();
  } catch (err) {
    next();
  }
};

// --- 2. PUBLIC ROUTES ---
router.get("/maintenance-status", async (req, res) => {
  try {
    const config = await getSystemConfig();
    res.json({ isMaintenance: config?.maintenanceMode || false, message: config?.maintenanceMsg });
  } catch (err) {
    res.json({ isMaintenance: false });
  }
});

// ADMIN ONLY: dulu publik -> siapa pun bisa matiin pendaftaran.
router.post("/maintenance-toggle", adminAuth, async (req, res) => {
  try {
    const mode = req.body?.mode === true;
    const config = await prisma.systemConfig.update({
      where: { id: 1 },
      data: { maintenanceMode: mode },
    });
    invalidateConfigCache(); // biar perubahan langsung kebaca, gak nunggu TTL
    res.json({ message: `Maintenance mode is now: ${config.maintenanceMode}`, status: config.maintenanceMode });
  } catch (err: any) {
    console.error("MAINTENANCE_TOGGLE_ERROR:", err.message);
    res.status(500).json({ message: "Gagal ubah mode maintenance" });
  }
});

router.get("/status", getRegistrationStatus);
router.get("/config/public", getRegistrationStatus);

router.get("/bib/check", checkBib);

router.get("/:code/bib-image", bibImageLimiter, async (req, res) => {
  try {
    const code = String(req.params.code);
    const buffer = await generateBibImage(code); 
    res.set("Content-Type", "image/png");
    res.set("Cache-Control", "private, max-age=600");
    res.send(buffer);
  } catch (err: any) {
    console.error("BIB_IMAGE_ERROR:", err.message);
    res.status(404).json({ message: "BIB_NOT_FOUND" });
  }
});

// --- 3. CORE REGISTRATION ROUTES ---
// checkMaintenance dipasang di depan agar saat maintenanceMode aktif,
// pendaftaran baru diblokir di level backend (503), bukan hanya di frontend.
router.post("/", checkMaintenance, writeLimiter, createRegistration);
router.get("/:code", getRegistrationDetail);
router.patch("/:code", updateRegistration);
router.post("/:code/confirm", confirm);
router.post("/:code/agree-terms", agree);
router.patch("/:code/status", setStatus); // sinkron status saat navigasi Kembali/Lanjut
router.post("/:code/bib", writeLimiter, setBib);

// --- 4. UTILITY & ADMIN TOOLS ---
// SEMUA route di bawah ini WAJIB adminAuth. Sebelumnya publik, artinya
// siapa pun yang buka F12 bisa bikin peserta PAID gratis / blast email.

router.post("/test-email-resend", adminAuth, async (req, res) => {
  try {
    const { email } = req.body;
    const emailList = Array.isArray(email) ? email : [email];
    if (emailList.length === 0) return res.status(400).json({ message: "Email tidak boleh kosong" });

    let successCount = 0;
    let failedCount = 0;
    const details = [];

    for (const targetEmail of emailList) {
      try {
        const regRaw = await prisma.registration.findFirst({
          where: { status: "PAID", participant: { email: targetEmail } },
          include: { participant: true, racePack: true },
        });

        if (!regRaw || !regRaw.racePack?.bibNumber) {
          details.push({ email: targetEmail, status: "FAILED", reason: "Data tidak ditemukan" });
          failedCount++;
          continue;
        }

        const bibBuffer = await generateBibImage(regRaw.registrationCode);
        await sendRegistrationEmail(regRaw.participant.email, regRaw.participant.fullName, String(regRaw.racePack.bibNumber), bibBuffer, regRaw.registrationCode);

        details.push({ email: targetEmail, status: "SUCCESS" });
        successCount++;

        if (emailList.length > 1) await new Promise(resolve => setTimeout(resolve, 1000));
      } catch (err: any) {
        details.push({ email: targetEmail, status: "ERROR", reason: err.message });
        failedCount++;
      }
    }

    res.json({ message: "Proses Resend Selesai", summary: { total_requested: emailList.length, successfully_sent: successCount, failed: failedCount }, details });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/blast-unprocessed-emails", adminAuth, async (req, res) => {
  try {
    const paidPayments = await prisma.payment.findMany({ where: { status: "PAID" }, select: { registrationId: true } });
    const paidRegistrationIds = paidPayments.map(p => p.registrationId);

    const toBlast = await prisma.registration.findMany({
      where: { id: { in: paidRegistrationIds }, status: "PAID", racePack: { is: null } },
      orderBy: { createdAt: 'asc' },
      include: { participant: true },
    });

    if (toBlast.length === 0) return res.json({ message: "Data sudah sinkron." });

    let successCount = 0;
    for (const reg of toBlast) {
      try {
        const bibBuffer = await generateBibImage(reg.registrationCode);
        const finalBibNumber = 2000 + reg.id;
        await sendRegistrationEmail(reg.participant.email, reg.participant.fullName, String(finalBibNumber), bibBuffer, reg.registrationCode);

        await prisma.registration.update({
          where: { id: reg.id },
          data: {
            status: 'PAID',
            updatedAt: new Date(),
            racePack: { upsert: { create: { bibNumber: finalBibNumber }, update: { bibNumber: finalBibNumber } } },
          }
        });

        successCount++;
        await new Promise(resolve => setTimeout(resolve, 1500));
      } catch (err: any) {
        if (err.message.includes("quota")) break;
      }
    }
    res.json({ message: "Blast Selesai", summary: { total_to_process: toBlast.length, successfully_sent: successCount } });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/manual-bulk-pending", adminAuth, async (req, res) => {
  try {
    const participants = req.body; 
    if (!Array.isArray(participants)) return res.status(400).json({ message: "Data harus berupa Array" });

    const pricing = await getPricing();
    const summary = { totalInput: participants.length, successCount: 0, failCount: 0, failures: [] as any[] };

    for (const p of participants) {
      try {
        const regCode = `DCR-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
        
        await prisma.$transaction(async (tx) => {
          // Kategori dari admin (default Umum), dinormalisasi -> "Pelajar"/"Umum".
          const rawCategory = p.category || "Umum";
          const normalizedCategory =
            rawCategory.charAt(0).toUpperCase() + rawCategory.slice(1).toLowerCase();

          // Prefix nomor BIB pakai aturan RESMI (kombinasi kategori x gender):
          // Pelajar Cewek=1 | Pelajar Cowok=2 | Umum Cowok=3 | Umum Cewek=4.
          const prefix = getBibPrefix(normalizedCategory, p.gender);

          let finalBib: number = 0;
          let isDuplicate = true;
          let attempts = 0;

          while (isDuplicate) {
            attempts++;
            const randomSuffix = Math.floor(Math.random() * 999) + 1;
            const checkBibNum = parseInt(`${prefix}${randomSuffix.toString().padStart(3, '0')}`);
            const existing = await tx.racePack.findFirst({ where: { bibNumber: checkBibNum } });
            if (!existing) { finalBib = checkBibNum; isDuplicate = false; }
            if (attempts > 1000) throw new Error("Slot BIB penuh!");
          }

          // 🚀 FIXED: SUNTIK SEMUA FIELD AGAR TIDAK KOSONG
          const reg = await tx.registration.create({
            data: {
              registrationCode: regCode,
              shirtSize: p.shirtSize,
              category: normalizedCategory as any,
              priceCategory: pricing.priceCategory,
              priceAmount: p.priceAmount || (pricing.priceAmount - (p.discountAmount || 0)),
              status: "PAYMENT_PENDING",
              participant: {
                create: {
                  email: p.email.toLowerCase().trim(),
                  fullName: p.fullName.toUpperCase(),
                  nik: p.nik || "-",
                  whatsapp: p.whatsapp || "-",
                  gender: p.gender,
                  address: p.address || "Pangkalpinang",
                  dateOfBirth: p.dateOfBirth ? new Date(p.dateOfBirth) : null,
                  bloodType: p.bloodType || "-",
                  medicalInfo: p.medicalInfo || "-",
                  emergencyName: p.emergencyName || "-",
                  emergencyPhone: p.emergencyPhone || "-",
                  emergencyRelation: p.emergencyRelation || "-",
                },
              },
              racePack: {
                create: {
                  bibNumber: finalBib,
                  bibName: p.bibName || p.fullName.split(' ')[0].toUpperCase(),
                },
              },
            },
          });

          await tx.payment.create({
            data: {
              orderId: `PAY-${regCode}-${Date.now()}`,
              registrationId: reg.id,
              amount: reg.priceAmount,
              originalAmount: pricing.priceAmount,
              status: "PENDING",
              paymentType: "manual_bulk_inject",
            },
          });
        });
        summary.successCount++;
      } catch (err: any) {
        summary.failCount++;
        summary.failures.push({ nama: p.fullName, error: err.message });
      }
    }
    res.json({ message: "Inject Bulk Selesai", summary });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

router.post("/manual-bulk-success", adminAuth, async (req, res) => {
  try {
    const participants = req.body;
    if (!Array.isArray(participants)) return res.status(400).json({ message: "Data harus berupa Array" });

    const pricing = await getPricing();
    const summary = { totalInput: participants.length, successCount: 0, failCount: 0, failures: [] as any[] };

    for (const p of participants) {
      try {
        const regCode = `DCR-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

        await prisma.$transaction(async (tx) => {
          // Kategori dari admin (default Umum), dinormalisasi -> "Pelajar"/"Umum".
          const rawCategory = p.category || "Umum";
          const normalizedCategory =
            rawCategory.charAt(0).toUpperCase() + rawCategory.slice(1).toLowerCase();

          // Prefix nomor BIB pakai aturan RESMI (kombinasi kategori x gender).
          const prefix = getBibPrefix(normalizedCategory, p.gender);

          let finalBib: number = 0;
          let isDuplicate = true;
          let attempts = 0;

          while (isDuplicate) {
            attempts++;
            const randomSuffix = Math.floor(Math.random() * 999) + 1;
            const checkBibNum = parseInt(`${prefix}${randomSuffix.toString().padStart(3, '0')}`);
            const existing = await tx.racePack.findFirst({ where: { bibNumber: checkBibNum } });
            if (!existing) { finalBib = checkBibNum; isDuplicate = false; }
            if (attempts > 1000) throw new Error("Slot BIB penuh!");
          }

          const priceAmount = p.priceAmount || (pricing.priceAmount - (p.discountAmount || 0));

          // Create Registration - Direct PAID
          const reg = await tx.registration.create({
            data: {
              registrationCode: regCode,
              shirtSize: p.shirtSize,
              category: normalizedCategory as any,
              priceCategory: pricing.priceCategory,
              priceAmount: priceAmount,
              status: "PAID",              // 🚀 Langsung Lunas
              confirmedAt: new Date(),
              participant: {
                create: {
                  email: p.email.toLowerCase().trim(),
                  fullName: p.fullName.toUpperCase(),
                  nik: p.nik || "-",
                  whatsapp: p.whatsapp || "-",
                  gender: p.gender,
                  address: p.address || "Pangkalpinang",
                  dateOfBirth: p.dateOfBirth ? new Date(p.dateOfBirth) : null,
                  bloodType: p.bloodType || "-",
                  medicalInfo: p.medicalInfo || "-",
                  emergencyName: p.emergencyName || "-",
                  emergencyPhone: p.emergencyPhone || "-",
                  emergencyRelation: p.emergencyRelation || "-",
                },
              },
              racePack: {
                create: {
                  bibNumber: finalBib,
                  bibName: p.bibName || p.fullName.split(' ')[0].toUpperCase(),
                },
              },
            },
          });

          // Create Payment - Direct PAID
          await tx.payment.create({
            data: {
              orderId: `PAY-MANUAL-${regCode}-${Date.now()}`,
              registrationId: reg.id,
              amount: priceAmount,
              originalAmount: pricing.priceAmount,
              status: "PAID" as any,        // 🚀 Langsung Lunas
              paymentType: "manual_bulk_paid",
              paidAt: new Date(),
            },
          });
        });
        summary.successCount++;
      } catch (err: any) {
        summary.failCount++;
        summary.failures.push({ nama: p.fullName, error: err.message });
      }
    }
    res.json({ message: "Inject Bulk Paid Selesai", summary });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});
router.post("/manual-to-midtrans", adminAuth, async (req, res) => {
  try {
    const p = req.body;
    const pricing = await getPricing();
    const systemFee = pricing.fee;
    let ticketPriceAfterDiscount = pricing.basePrice;

    if (p.couponCode) {
        const couponRes = await applyCouponService(p.couponCode, pricing.basePrice);
        ticketPriceAfterDiscount = pricing.basePrice - couponRes.discount;
    }

    const totalGrossAmount = ticketPriceAfterDiscount + systemFee;
    const regCode = `DCR-${Math.random().toString(36).substring(2, 7).toUpperCase()}`;
    const orderId = `MANUAL-${regCode}-${Date.now()}`;

    const transaction = await snap.createTransaction({
      transaction_details: { order_id: orderId, gross_amount: totalGrossAmount },
      customer_details: { first_name: p.fullName, email: p.email, phone: p.whatsapp },
      item_details: [
        { id: "COLOR_RUN", price: ticketPriceAfterDiscount, quantity: 1, name: `Djoeang Color Run 2027 - Tiket Lari` },
        { id: "FEE", price: systemFee, quantity: 1, name: "Service Fee" }
      ],
      callbacks: { finish: getFinishUrl() },
    } as any);

    const rawCategory = p.category || "Umum";
    const normalizedCategory = rawCategory.charAt(0).toUpperCase() + rawCategory.slice(1).toLowerCase();

    const result = await prisma.$transaction(async (tx) => {
      const finalBib = await generateNextBib(tx, normalizedCategory, p.gender);

      const reg = await tx.registration.create({
        data: {
          registrationCode: regCode,
          shirtSize: p.shirtSize,
          category: normalizedCategory as any,
          priceCategory: pricing.priceCategory,
          priceAmount: totalGrossAmount,
          status: "PAYMENT_PENDING",
          participant: {
            create: {
              email: p.email.toLowerCase().trim(),
              fullName: p.fullName.toUpperCase(),
              nik: p.nik,
              whatsapp: p.whatsapp,
              gender: p.gender,
              address: p.address,
            },
          },
          racePack: {
            create: {
              bibNumber: finalBib,
              bibName: p.bibName?.toUpperCase() || p.fullName.split(' ')[0].toUpperCase(),
            },
          },
        },
      });

      await tx.payment.create({
        data: {
          orderId: orderId,
          registrationId: reg.id,
          // FIX: originalAmount wajib ada sesuai schema Prisma
          originalAmount: pricing.priceAmount, 
          amount: totalGrossAmount,
          status: "PENDING",
          snapToken: transaction.token,
          paymentType: "MIDTRANS_MANUAL",
        }
      });
      return reg;
    });

    res.json({ message: `Inject Berhasil!`, registrationCode: result.registrationCode, paymentLink: `https://app.midtrans.com/snap/v2/vtweb/${transaction.token}` });
  } catch (err: any) {
    res.status(500).json({ message: "Gagal: " + err.message });
  }
});

router.post("/inject-early-bird", adminAuth, async (req, res) => {
  try {
    const participants = req.body; 
    const summary = {
      totalInput: participants.length,
      successCount: 0,
      failCount: 0,
      failures: [] as any[] // Tempat nampung info yang gagal
    };

    for (const p of participants) {
      try {
        await prisma.$transaction(async (tx) => {
          
          let finalBib: number = 0;
          let isDuplicate = true;
          let prefix = 0;

          // 1. Tentukan Prefix
          if (p.category.toLowerCase().includes("pelajar")) {
            prefix = p.gender.toLowerCase().includes("perempuan") ? 1 : 2;
          } else {
            prefix = p.gender.toLowerCase().includes("perempuan") ? 4 : 3;
          }

          // 2. Loop Random BIB Anti-Tabrakan (Cek ke database)
          let attempts = 0;
          while (isDuplicate) {
            attempts++;
            const randomSuffix = Math.floor(Math.random() * 999) + 1; 
            const checkBibNum = parseInt(`${prefix}${randomSuffix.toString().padStart(3, '0')}`);
            
            const existing = await tx.racePack.findFirst({
              where: { bibNumber: checkBibNum }
            });

            if (!existing) {
              finalBib = checkBibNum;
              isDuplicate = false;
            }

            if (attempts > 1000) throw new Error("Slot BIB untuk kategori ini sudah penuh!");
          }

          // 3. CREATE REGISTRATION
          const reg = await tx.registration.create({
            data: {
              registrationCode: p.registrationCode,
              category: p.category,
              shirtSize: p.shirtSize,
              priceCategory: "EARLY_BIRD",
              priceAmount: 0,
              status: "PAID",
              confirmedAt: new Date(),
              participant: {
                create: {
                  email: p.email.toLowerCase().trim(),
                  fullName: p.fullName.toUpperCase(),
                  nik: p.nik || "-",
                  gender: p.gender,
                  whatsapp: p.whatsapp,
                  address: p.address,
                  medicalInfo: p.medicalInfo || "-",
                },
              },
              racePack: {
                create: {
                  bibNumber: finalBib,
                  bibName: p.bibName,
                },
              },
            }
          });

          await tx.payment.create({
            data: {
              orderId: `EB-PAY-${reg.registrationCode}-${Date.now()}`,
              registrationId: reg.id,
              amount: 0,
              originalAmount: 0,
              status: "PAID" as any, 
              paymentType: "early_bird_eo",
              paidAt: new Date()
            }
          });
        });

        summary.successCount++;
      } catch (err: any) {
        summary.failCount++;
        let reason = err.message;
        if (err.code === 'P2002') {
          reason = `Duplikat pada field: ${err.meta?.target || 'Email/RegCode'}`;
        }

        summary.failures.push({
          nama: p.fullName,
          email: p.email,
          error: reason
        });
      }
    }

    res.json({ 
      message: summary.failCount > 0 ? "Inject selesai dengan beberapa error" : "Sultan Inject Berhasil Total!",
      summary 
    });

  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

export default router;