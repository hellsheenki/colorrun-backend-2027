import { Request, Response } from "express";
import prisma from "../utils/prisma";
import { Prisma } from "@prisma/client";
import midtransClient from "midtrans-client";
import ExcelJS from "exceljs";
import { getPricing } from "../services/pricing.service";
import { applyCouponService } from "../services/coupon.service";
import { invalidateConfigCache } from "../utils/configCache";
import { generateNextBib } from "../services/bib.service";
import { generateBibImage } from "../services/bib-generator.service";
import { sendRegistrationEmail } from "../services/email.service";
import { core, applySettlement } from "../services/settlement.service";
import { getFinishUrl } from "../services/payment.service";
import { REG_INCLUDE, flattenRegistration, flattenMany } from "../utils/registrationView";

// Inisialisasi Midtrans Snap
const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: process.env.MIDTRANS_SERVER_KEY as string,
  clientKey: process.env.MIDTRANS_CLIENT_KEY as string,
});

/* ================= 1. DASHBOARD STATS & DATA (FULL LIST) ================= */
export async function getAdminDashboard(req: Request, res: Response) {
  try {
    const rawRegs = await prisma.registration.findMany({
      orderBy: { createdAt: 'desc' },
      include: { Payment: true, participant: true, racePack: true }
    });
    const registrations = flattenMany(rawRegs);

    const stats = {
      totalRevenue: registrations.filter(r => r.status === "PAID").reduce((acc, curr) => acc + curr.priceAmount, 0),
      totalParticipants: registrations.length,
      paidParticipants: registrations.filter(r => r.status === "PAID").length,
      
      // Breakdown Ganti ke Gender karena Kategori sudah tunggal
      genderStats: {
        male: registrations.filter(r => (r.gender.toLowerCase().includes("laki") || r.gender.toLowerCase() === "l") && r.status === "PAID").length,
        female: registrations.filter(r => (r.gender.toLowerCase().includes("perempuan") || r.gender.toLowerCase() === "p") && r.status === "PAID").length
      },

      shirtSizes: registrations.filter(r => r.status === "PAID").reduce((acc: any, curr) => {
        acc[curr.shirtSize] = (acc[curr.shirtSize] || 0) + 1;
        return acc;
      }, {})
    };

    res.json({ stats, registrations });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

/* ================= 2. UPDATE DATA (BY ADMIN) ================= */
export async function adminUpdateParticipant(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    
    // Kita bongkar semua isinya dari req.body satu per satu
    const { 
      fullName,
      email,
      nik,
      whatsapp,
      gender,
      address,
      dateOfBirth,
      bloodType,
      medicalInfo,
      emergencyName,
      emergencyPhone,
      emergencyRelation,
      shirtSize,
      category,
      priceCategory,
      priceAmount,
      status,
      bibNumber,
      bibName,
      couponCode
    } = req.body;

    // Proses Update ke Database Prisma. Identitas peserta -> Participant,
    // nomor/nama BIB -> RacePack (upsert), sisanya field Registration.
    const bibInt = bibNumber ? parseInt(bibNumber.toString()) : null;
    const updated = await prisma.registration.update({
      where: { registrationCode: code },
      include: REG_INCLUDE,
      data: {
        // Field Registration
        shirtSize: shirtSize,
        category: category,
        priceCategory: priceCategory,
        status: status,
        couponCode: couponCode || null,
        priceAmount: priceAmount ? parseInt(priceAmount.toString()) : undefined,
        updatedAt: new Date(),

        // Identitas peserta -> Participant (nested update)
        participant: {
          update: {
            fullName: fullName,
            email: email?.toLowerCase().trim(),
            nik: nik,
            whatsapp: whatsapp,
            gender: gender,
            address: address,
            bloodType: bloodType,
            medicalInfo: medicalInfo,
            emergencyName: emergencyName,
            emergencyPhone: emergencyPhone,
            emergencyRelation: emergencyRelation,
            dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
          },
        },

        // Nomor & nama BIB -> RacePack (buat kalau belum ada)
        racePack: {
          upsert: {
            create: { bibNumber: bibInt, bibName: bibName?.toUpperCase() },
            update: { bibNumber: bibInt, bibName: bibName?.toUpperCase() },
          },
        },
      }
    });

    res.json({
      message: "DATABASE BERHASIL DISINKRONKAN SULTAN! ðŸš€",
      data: flattenRegistration(updated)
    });

  } catch (err: any) {
    console.error("UPDATE_ERROR_LOG:", err.message);
    
    // Filter error kalau ada data unik yang kembar (P2002)
    if (err.code === 'P2002') {
      return res.status(400).json({ 
        message: "Gagal! Nomor BIB atau NIK sudah dipakai orang lain." 
      });
    }

    res.status(500).json({ 
      message: "Server Puyeng pas Update: " + err.message 
    });
  }
}

/* ================= 3. GET RECOVERY LINK (EXISTING TOKEN) ================= */
export async function getRecoveryLink(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    const payment = await prisma.payment.findFirst({
      where: { 
        registration: { registrationCode: code },
        status: "PENDING"
      },
      orderBy: { createdAt: 'desc' }
    });

    if (!payment || !payment.snapToken) {
      return res.status(404).json({ message: "Link pembayaran tidak ditemukan atau sudah lunas." });
    }

    const recoveryLink = `https://app.midtrans.com/snap/v2/vtweb/${payment.snapToken}`;
    res.json({ recoveryLink });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

/* ================= 4. RENEW EXPIRED LINK (DYNAMIC PRICE SYNC) ================= */
export async function renewPaymentLink(req: Request, res: Response) {
  try {
    const code = req.params.code as string;

    const registration = await prisma.registration.findUnique({
      where: { registrationCode: code },
      include: { participant: true },
    });

    if (!registration) return res.status(404).json({ message: "Pendaftaran tidak ditemukan" });
    if (registration.status === "PAID") return res.status(400).json({ message: "Peserta sudah lunas." });

    // 1. Ambil Config Harga & Fee terbaru dari Database
    const pricing = await getPricing(); 
    
    // SESUAIKAN DENGAN TYPE: { priceCategory, priceAmount, basePrice, fee }
    const baseTicketPrice = pricing.basePrice; // Harga Tiket (Normal/Presale)
    const dbServiceFee = pricing.fee;          // Fee (5000)
    
    let discountAmount = 0;
    let ticketAfterDiscount = baseTicketPrice;

    // 2. CEK KUPON
    if (registration.couponCode) {
      try {
        const couponRes = await applyCouponService(registration.couponCode, baseTicketPrice);
        discountAmount = couponRes.discount;
        ticketAfterDiscount = baseTicketPrice - discountAmount;
      } catch (err) {
        await prisma.registration.update({
          where: { id: registration.id },
          data: { couponCode: null }
        });
      }
    }

    // 3. TOTAL AKHIR (Tiket Diskon + Fee)
    const totalGrossAmount = ticketAfterDiscount + dbServiceFee;
    const newOrderId = `RENEW-${registration.registrationCode}-${Date.now()}`;

    // 4. Request ke Midtrans
    const parameter = {
      transaction_details: {
        order_id: newOrderId,
        gross_amount: totalGrossAmount,
      },
      customer_details: {
        first_name: registration.participant.fullName,
        email: registration.participant.email,
        phone: registration.participant.whatsapp,
      },
      item_details: [
        {
          id: registration.category,
          price: ticketAfterDiscount,
          quantity: 1,
          name: `Color Run 2027 - ${registration.category}${registration.couponCode ? ' (Promo)' : ''}`,
        },
        {
          id: "FEE",
          price: dbServiceFee, // Pakai properti .fee
          quantity: 1,
          name: "Service Fee",
        }
      ],
      callbacks: { finish: getFinishUrl() },
    };

    const transaction = await snap.createTransaction(parameter);

    // 5. Sinkronkan ke Database
    await prisma.$transaction([
  prisma.registration.update({
    where: { id: registration.id },
    data: { 
      priceAmount: totalGrossAmount, 
      status: "PAYMENT_PENDING",
      // --- TAMBAHKAN INI MAIL BIAR SINKRON ---
      couponCode: registration.couponCode 
    }
  }),
  prisma.payment.create({
    data: {
      orderId: newOrderId,
      registrationId: registration.id,
      originalAmount: baseTicketPrice + dbServiceFee,
      amount: totalGrossAmount,
      discountAmount: discountAmount,
      couponCode: registration.couponCode,
      status: "PENDING",
      snapToken: transaction.token,
    },
  })
]);

    res.json({ 
      message: "Link baru berhasil di-generate sesuai config database!",
      recoveryLink: `https://app.midtrans.com/snap/v2/vtweb/${transaction.token}` 
    });

  } catch (err: any) {
    console.error("RENEW_ERROR:", err.message);
    res.status(500).json({ message: "Gagal renew link: " + err.message });
  }
}

/* ================= 5. EXPORT TO EXCEL (FIX TOTAL) ================= */
export async function exportToExcel(req: Request, res: Response) {
  try {
    const { status, priceTier } = req.query; // Hapus category dari query

    const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
    if (!config) throw new Error("Config system tidak ditemukan!");

    const whereClause: any = {};
    if (status && status !== 'all') whereClause.status = status;
    if (priceTier && priceTier !== 'all') {
      whereClause.priceCategory = priceTier; 
    }

    const rawParticipants = await prisma.registration.findMany({
      where: whereClause,
      include: {
        Payment: {
          where: { status: 'PAID' as any },
          orderBy: { createdAt: 'desc' }
        },
        participant: true,
        racePack: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    // Flatten supaya kolom Excel (nama, BIB, gender, dll) tetap di level atas.
    const participants = rawParticipants.map((r) => ({ ...flattenRegistration(r), Payment: (r as any).Payment }));

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Djoeang Color Run 2027";
    workbook.created = new Date();
    const worksheet = workbook.addWorksheet("Data Peserta Color Run", {
      views: [{ state: "frozen", ySplit: 3 }], // header nempel saat scroll
    });

    // Palet tema (cyan-700 primary, lime accent, slate netral)
    const C = {
      primary: "FF0E7490",   // cyan-700
      primarySoft: "FFECFEFF", // cyan-50
      zebra: "FFF8FAFC",     // slate-50
      lime: "FF3F6212",      // lime-800 (teks lunas)
      amber: "FFB45309",     // amber-700 (teks pending)
      slate: "FF334155",
      border: "FFE2E8F0",
    };
    const thin = {
      top: { style: "thin" as const, color: { argb: C.border } },
      left: { style: "thin" as const, color: { argb: C.border } },
      bottom: { style: "thin" as const, color: { argb: C.border } },
      right: { style: "thin" as const, color: { argb: C.border } },
    };

    // KOLOM: sekarang menampilkan GENDER + KATEGORI (Pelajar/Umum), tidak lagi cuma satu.
    const headers = [
      "NO", "KODE REG", "BIB", "BIB NAME", "NAMA LENGKAP", "STATUS",
      "GENDER", "KATEGORI", "TIER HARGA", "KODE KUPON", "POTONGAN",
      "TOTAL BAYAR", "UKURAN KAOS", "WHATSAPP", "EMAIL", "TGL DAFTAR",
    ];
    const widths = [5, 18, 9, 24, 32, 12, 13, 13, 16, 18, 14, 16, 13, 20, 30, 22];
    const COLS = headers.length; // 16
    widths.forEach((w, i) => (worksheet.getColumn(i + 1).width = w));

    // --- BANNER JUDUL (row 1) ---
    worksheet.mergeCells(1, 1, 1, COLS);
    const titleCell = worksheet.getCell(1, 1);
    titleCell.value = "DJOEANG COLOR RUN 2027";
    titleCell.font = { name: "Arial Black", bold: true, italic: true, size: 20, color: { argb: "FFFFFFFF" } };
    titleCell.alignment = { vertical: "middle", horizontal: "center" };
    titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.primary } };
    worksheet.getRow(1).height = 42;

    // --- SUBTITLE (row 2) ---
    worksheet.mergeCells(2, 1, 2, COLS);
    const subCell = worksheet.getCell(2, 1);
    subCell.value = `REKAP DATA PESERTA  •  Total ${participants.length} Runner  •  Dicetak ${new Date().toLocaleString("id-ID")}`;
    subCell.font = { bold: true, italic: true, size: 10, color: { argb: C.slate } };
    subCell.alignment = { vertical: "middle", horizontal: "center" };
    subCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.primarySoft } };
    worksheet.getRow(2).height = 22;

    // --- HEADER TABEL (row 3) ---
    const headerRow = worksheet.getRow(3);
    headerRow.values = headers;
    headerRow.height = 26;
    headerRow.eachCell((cell) => {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.primary } };
      cell.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
      cell.alignment = { vertical: "middle", horizontal: "center" };
      cell.border = thin;
    });
    worksheet.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: COLS } };

    // --- DATA (row 4+) ---
    participants.forEach((p: any, index: number) => {
      const pay = p.Payment?.[0];
      const currentTier = (p.priceCategory || "NORMAL").toUpperCase();
      const priceBaseTier = currentTier.includes("EARLY") ? config.priceEarlyBird :
        currentTier.includes("PRESALE") ? config.pricePresale : config.priceNormal;
      const discountVal = pay?.discountAmount || 0;
      const isPaid = p.status === "PAID";

      const row = worksheet.addRow([
        index + 1,
        p.registrationCode,
        p.bibNumber || "-",
        (p.bibName || "").toUpperCase(),
        (p.fullName || "").toUpperCase(),
        isPaid ? "LUNAS" : "PENDING",
        (p.gender || "-").toUpperCase(),
        (p.category || "-").toUpperCase(),
        currentTier,
        pay?.couponCode || p.couponCode || "-",
        Number(discountVal),
        Number(priceBaseTier - discountVal),
        (p.shirtSize || "-").toUpperCase(),
        p.whatsapp,
        (p.email || "").toLowerCase(),
        p.createdAt ? new Date(p.createdAt).toLocaleString("id-ID") : "-",
      ]);

      row.height = 20;
      row.eachCell((cell, col) => {
        cell.border = thin;
        cell.font = { size: 9, color: { argb: C.slate } };
        // Nama & email rata kiri, sisanya tengah
        cell.alignment = { vertical: "middle", horizontal: col === 5 || col === 15 ? "left" : "center" };
        if (index % 2 === 1) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: C.zebra } };
        }
      });

      // Format angka rupiah untuk POTONGAN (11) & TOTAL BAYAR (12)
      row.getCell(11).numFmt = '#,##0';
      row.getCell(12).numFmt = '"Rp"#,##0';
      // Warna status
      const statusCell = row.getCell(6);
      statusCell.font = { bold: true, size: 9, color: { argb: isPaid ? C.lime : C.amber } };
    });

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=REKAP_DJOEANG_COLOR_RUN_2026.xlsx`);
    return res.status(200).send(buffer);
  } catch (err: any) {
    res.status(500).json({ message: "Gagal Export: " + err.message });
  }
}

/* ================= 6. DASHBOARD ANALYTICS (CHARTS) ================= */
export async function getDashboardStats(req: Request, res: Response) {
  try {
    const { range = 'week', status } = req.query;

    const tableWhere: any = {};
    if (status && status !== 'all') tableWhere.status = status;

    const startDate = new Date();
    const days = range === 'month' ? 30 : range === 'year' ? 365 : 7;
    startDate.setDate(startDate.getDate() - days);

    const [allPaidRegs, rawFilteredRegs, paidTiers, rawRecent] = await Promise.all([
      prisma.registration.findMany({
        where: { status: "PAID" },
        include: { participant: { select: { gender: true } } },
      }),
      prisma.registration.findMany({
        where: tableWhere,
        orderBy: { createdAt: 'desc' },
        // Ikutkan data Payment (khusus yang PAID) supaya kolom kupon/diskon di
        // tabel Data Peserta ke-load. Sebelumnya p.Payment undefined -> kupon
        // & potongan harga nggak pernah tampil di frontend.
        include: {
          Payment: {
            where: { status: "PAID" },
            select: { status: true, discountAmount: true, amount: true, couponCode: true },
          },
          participant: true,
          racePack: true,
        },
      }),
      prisma.registration.groupBy({
        by: ['priceCategory'],
        where: { status: "PAID" },
        _count: { id: true },
        _sum: { priceAmount: true }
      }),
      prisma.registration.findMany({
        where: { status: "PAID" },
        orderBy: { paidAt: 'desc' },
        take: 6,
        select: { id: true, category: true, createdAt: true, participant: { select: { fullName: true } } }
      })
    ]);

    // Flatten tabel peserta; ratakan nama di recent activities.
    const filteredRegs = rawFilteredRegs.map((r) => ({ ...flattenRegistration(r), Payment: (r as any).Payment }));
    const recent = rawRecent.map((r: any) => ({ id: r.id, fullName: r.participant?.fullName ?? "", category: r.category, createdAt: r.createdAt }));

    const tiers = {
      earlyBird: {
        count: paidTiers.find(t => t.priceCategory === 'early_bird')?._count.id || 0,
        revenue: paidTiers.find(t => t.priceCategory === 'early_bird')?._sum.priceAmount || 0
      },
      presale: {
        count: paidTiers.find(t => t.priceCategory === 'presale')?._count.id || 0,
        revenue: paidTiers.find(t => t.priceCategory === 'presale')?._sum.priceAmount || 0
      },
      normal: {
        count: paidTiers.find(t => t.priceCategory === 'normal')?._count.id || 0,
        revenue: paidTiers.find(t => t.priceCategory === 'normal')?._sum.priceAmount || 0
      }
    };

    const totalRevenue = allPaidRegs.reduce((acc, curr) => acc + (curr.priceAmount || 0), 0);
    const maleRevenue = allPaidRegs.filter(r => (r.participant?.gender || "").toLowerCase().includes("laki")).reduce((acc, curr) => acc + (curr.priceAmount || 0), 0);
    const femaleRevenue = allPaidRegs.filter(r => (r.participant?.gender || "").toLowerCase().includes("perempuan")).reduce((acc, curr) => acc + (curr.priceAmount || 0), 0);

    const trendDataMap: Record<string, any> = {};
    allPaidRegs.filter(r => r.paidAt && r.paidAt >= startDate).forEach((reg) => {
      if (!reg.paidAt) return;
      const dateLabel = reg.paidAt.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
      const fullDate = reg.paidAt.toISOString().split('T')[0];
      if (!trendDataMap[fullDate]) trendDataMap[fullDate] = { date: dateLabel, count: 0, rawDate: reg.paidAt };
      trendDataMap[fullDate].count += 1;
    });

    return res.json({
      stats: {
        totalRevenue,
        paidParticipants: allPaidRegs.length,
        totalParticipants: await prisma.registration.count(),
        tiers,
        categories: {
          male: { revenue: maleRevenue },
          female: { revenue: femaleRevenue }
        },
        shirtSizes: allPaidRegs.reduce((acc: any, curr) => {
          acc[curr.shirtSize] = (acc[curr.shirtSize] || 0) + 1;
          return acc;
        }, {}),
        registrationTrend: Object.values(trendDataMap).sort((a: any, b: any) => a.rawDate.getTime() - b.rawDate.getTime()),
        recentActivities: recent
      },
      registrations: filteredRegs 
    });
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
}

/* ================= 7. SYSTEM CONFIG (GET & UPDATE) ================= */

// Ambil semua settingan (Harga, Tanggal, S&K, Maintenance)
export async function getSystemConfig(req: Request, res: Response) {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
    res.json(config);
  } catch (err: any) {
    res.status(500).json({ message: "Gagal ambil konfigurasi" });
  }
}

// Simpan perubahan settingan dari Dashboard Admin
export const updateSystemConfig = async (req: Request, res: Response) => {
  try {
    const data = req.body;

    // Logic Sultan: Update data di ID 1 (Pusat Komando)
    const updatedConfig = await prisma.systemConfig.update({
      where: { id: 1 },
      data: {
        maintenanceMode: data.maintenanceMode,
        maintenanceMsg: data.maintenanceMsg,
        rules: data.rules,
        
        // Pastikan angka masuk sebagai Integer
        priceEarlyBird: parseInt(data.priceEarlyBird),
        pricePresale: parseInt(data.pricePresale),
        priceNormal: parseInt(data.priceNormal),
        serviceFee: parseInt(data.serviceFee),

        // Kuota per tier (0 = unlimited). Fallback 0 kalau kosong/NaN.
        quotaEarlyBird: parseInt(data.quotaEarlyBird) || 0,
        quotaPresale: parseInt(data.quotaPresale) || 0,
        quotaNormal: parseInt(data.quotaNormal) || 0,

        // Pastikan tanggal masuk sebagai format DateTime
        earlyBirdStart: new Date(data.earlyBirdStart),
        earlyBirdEnd: new Date(data.earlyBirdEnd),
        presaleStart: new Date(data.presaleStart),
        presaleEnd: new Date(data.presaleEnd),
        normalStart: new Date(data.normalStart),
        normalEnd: new Date(data.normalEnd),

        routeMapUrl: data.routeMapUrl,
        locationName: data.locationName,
        racepackDate: data.racepackDate,
        operationalHours: data.operationalHours,
      },
    });

    invalidateConfigCache(); // reset cache biar harga/jadwal baru langsung aktif

    return res.status(200).json({
      message: "KONFIGURASI BERHASIL DIUPDATE!",
      config: updatedConfig,
    });
  } catch (error: any) {
    console.error("Update Config Error:", error);
    return res.status(500).json({ message: "Gagal update konfigurasi server" });
  }
};

/* ================= 8. SEARCH REGISTRATION (SULTAN MULTI-QUERY) ================= */
export async function searchRegistration(req: Request, res: Response) {
  try {
    const { query } = req.query;
    const s = String(query || "").trim();

    if (!s) {
      return res.status(400).json({ message: "Query kosong!" });
    }

    const numValue = parseInt(s);
    const isNumeric = !isNaN(numValue);

    // PAKAI TIPE DATA RESMI PRISMA BIAR RENDER GAK REWEL.
    // Field identitas ada di Participant, BIB di RacePack -> pakai relation filter.
    const orConditions: Prisma.RegistrationWhereInput[] = [
      { registrationCode: { contains: s } },
      { participant: { fullName: { contains: s } } },
      { participant: { email: { contains: s } } },
      { participant: { nik: { contains: s } } },
      { participant: { whatsapp: { contains: s } } },
      { racePack: { bibName: { contains: s } } },
    ];

    // KALAU ANGKA, CARI DI BIB (EQUALS)
    if (isNumeric) {
      orConditions.push({ racePack: { bibNumber: numValue } });
    }

    const raw = await prisma.registration.findMany({
      where: {
        OR: orConditions,
      },
      include: REG_INCLUDE,
      take: 30
    });

    if (raw.length === 0) {
      return res.status(404).json({ message: "Zonk!" });
    }

    const participants = flattenMany(raw).map((p) => ({
      id: p.id, fullName: p.fullName, email: p.email, nik: p.nik, status: p.status,
      category: p.category, bibNumber: p.bibNumber, bibName: p.bibName,
      registrationCode: p.registrationCode, whatsapp: p.whatsapp, gender: p.gender,
    }));

    return res.status(200).json(participants);
  } catch (error: any) {
    console.error("Error Search:", error.message);
    return res.status(500).json({ message: "Server puyeng" });
  }
}

/* ================= 9. COUPON MANAGEMENT (CRUD) ================= */
export async function createCoupon(req: Request, res: Response) {
  try {
    const { code, discountValue, maxUsage, startDate, endDate } = req.body;
    
    const coupon = await prisma.coupon.create({
      data: {
        code: code.toUpperCase().trim(),
        discountValue: parseInt(discountValue.toString()),
        maxUsage: maxUsage ? parseInt(maxUsage.toString()) : null,
        startDate: startDate ? new Date(startDate) : new Date(),
        endDate: endDate ? new Date(endDate) : null,
        isActive: true
      }
    });

    res.json({ message: "Kupon Gacor Berhasil Dibuat!", data: coupon });
  } catch (err: any) {
    console.error("Create Coupon Error:", err.message);
    res.status(500).json({ message: "Gagal! Kode kupon mungkin sudah ada atau server rewel." });
  }
}

export async function getAllCoupons(req: Request, res: Response) {
  try {
    const coupons = await prisma.coupon.findMany({ 
      orderBy: { createdAt: 'desc' } 
    });

    const syncedCoupons = await Promise.all(coupons.map(async (c) => {
      // SULTAN LOGIC: Hitung jumlah sukses payment yang dapet diskon kode ini
      const realPaidCount = await prisma.payment.count({
        where: { 
          couponCode: c.code,
          status: "PAID" // Hanya hitung yang beneran setor duit
        }
      });

      return { 
        ...c, 
        usedCount: realPaidCount 
      };
    }));

    res.json(syncedCoupons);
  } catch (err: any) {
    res.status(500).json({ message: "Gagal sinkron kupon: " + err.message });
  }
}

export async function getCouponDetail(req: Request, res: Response) {
  try {
    const code = req.params.code as string;
    
    // Cari di Payment yang LUNAS pakai kode kupon ini, ambil data orangnya dari Participant.
    const successPayments = await prisma.payment.findMany({
      where: {
        couponCode: code.toUpperCase().trim(),
        status: "PAID"
      },
      include: {
        registration: {
          select: {
            category: true,
            registrationCode: true,
            participant: {
              select: { fullName: true, gender: true, email: true, whatsapp: true }
            }
          }
        }
      },
      orderBy: { paidAt: 'desc' }
    });

    // Rapihin datanya biar Frontend tinggal makan (lengkap: nama, gender, kontak).
    const participants = successPayments.map(p => ({
      fullName: p.registration?.participant?.fullName ?? "",
      gender: p.registration?.participant?.gender ?? "",
      email: p.registration?.participant?.email ?? "",
      whatsapp: p.registration?.participant?.whatsapp ?? "",
      category: p.registration?.category ?? "",
      registrationCode: p.registration?.registrationCode ?? "",
      paidAt: p.paidAt,
      amount: p.amount,
      discountAmount: p.discountAmount,
    }));

    res.json(participants);
  } catch (err: any) {
    res.status(500).json({ message: "Gagal ambil detail: " + err.message });
  }
}

export async function updateCoupon(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { code, discountValue, maxUsage, endDate } = req.body;

    const updated = await prisma.coupon.update({
      where: { id: parseInt(id as string) },
      data: {
        code: code ? code.toUpperCase().trim() : undefined,
        discountValue: discountValue ? parseInt(discountValue.toString()) : undefined,
        maxUsage: maxUsage !== undefined ? (maxUsage ? parseInt(maxUsage.toString()) : null) : undefined,
        endDate: endDate ? new Date(endDate) : null,
      }
    });

    res.json({ message: "Kupon Berhasil Diupdate Sultan!", data: updated });
  } catch (err: any) {
    res.status(500).json({ message: "Update Gagal: " + err.message });
  }
}

export async function toggleCouponStatus(req: Request, res: Response) {
  try {
    const { id } = req.params;
    const { isActive } = req.body;
    
    await prisma.coupon.update({
      where: { id: parseInt(id as string) },
      data: { isActive }
    });

    res.json({ message: "Status Kupon Berhasil Diubah!" });
  } catch (err: any) {
    res.status(500).json({ message: "Gagal ubah status: " + err.message });
  }
}

export async function deleteCoupon(req: Request, res: Response) {
  try {
    const { id } = req.params;
    
    await prisma.coupon.delete({ 
      where: { id: parseInt(id as string) } 
    });

    res.json({ message: "Kupon Berhasil Dimusnahkan!" });
  } catch (err: any) {
    res.status(500).json({ message: "Gagal hapus: " + err.message });
  }
}

export async function syncPaidParticipantsLogic(req: Request, res: Response) {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
    if (!config) return res.status(404).json({ message: "Config tidak ditemukan!" });

    const participants = await prisma.registration.findMany({
      where: { status: "PAID" },
      include: { 
        Payment: { where: { status: "PAID" } } 
      }
    });

    console.log(`Memulai pencucian data untuk ${participants.length} peserta...`);
    let updatedCount = 0;

    for (const p of participants) {
      const pay = p.Payment?.[0]; 
      
      let baseTierPrice = 0;
      const tierLabel = (p.priceCategory || "NORMAL").toUpperCase();
      
      if (tierLabel.includes("EARLY")) baseTierPrice = config.priceEarlyBird;
      else if (tierLabel.includes("PRESALE")) baseTierPrice = config.pricePresale;
      else baseTierPrice = config.priceNormal;

      const actualCoupon = pay?.couponCode || p.couponCode; 
      const actualDiscount = pay?.discountAmount || 0;
      const newPriceAmount = baseTierPrice - actualDiscount;

      try {
        await prisma.$transaction([
          prisma.registration.update({
            where: { id: p.id },
            data: {
              couponCode: actualCoupon || null,
              priceAmount: newPriceAmount,
            }
          }),
          prisma.payment.updateMany({
            where: { registrationId: p.id, status: "PAID" },
            data: {
              couponCode: actualCoupon || null,
              discountAmount: actualDiscount
            }
          })
        ]);
        updatedCount++;
        
        // Log setiap 50 data biar lu bisa pantau di Render Logs
        if (updatedCount % 50 === 0) {
          console.log(`âœ… Berhasil mencuci ${updatedCount} data...`);
        }
      } catch (singleErr: any) {
        console.error(`âŒ Gagal update ID ${p.id}:`, singleErr.message);
      }
    }

    res.json({ 
      message: "Database PAID Berhasil Dicuci Bersih Tanpa Antre! ðŸ§¼", 
      total_updated: updatedCount,
      logic: "Registration.priceAmount = Tier - Discount"
    });

  } catch (err: any) {
    console.error("GLOBAL_SYNC_ERROR:", err.message);
    res.status(500).json({ message: "Gagal cuci data: " + err.message });
  }
}
export const searchRacepackParticipants = async (req: Request, res: Response) => {
  try {
    const q = req.query.q as string;
    if (!q) return res.json([]);

    const raw = await prisma.registration.findMany({
      where: {
        status: "PAID",
        OR: [
          { registrationCode: { contains: q } },
          { participant: { fullName: { contains: q } } },
          { participant: { email: { contains: q } } },
          { participant: { nik: { contains: q } } },
          { racePack: { bibName: { contains: q } } },
          ...(!isNaN(Number(q)) ? [{ racePack: { bibNumber: Number(q) } }] : [])
        ]
      },
      include: REG_INCLUDE,
      take: 5
    });

    const participants = flattenMany(raw).map((p) => ({
      registrationCode: p.registrationCode, fullName: p.fullName, email: p.email,
      whatsapp: p.whatsapp, nik: p.nik, bibNumber: p.bibNumber, bibName: p.bibName,
      category: p.category, shirtSize: p.shirtSize,
      isRacepackTaken: p.isRacepackTaken, racepackTakenAt: p.racepackTakenAt,
    }));

    res.json(participants);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// 2. Toggle Status Pengambilan (Update Status)
export const toggleRacepackStatus = async (req: Request, res: Response) => {
  try {
    const code = req.params.code as string;
    const { takenStatus } = req.body; 

    // Cari dulu datanya
    const registration = await prisma.registration.findFirst({
      where: { registrationCode: code, status: "PAID" }
    });

    if (!registration) {
      return res.status(404).json({ message: "Peserta tidak ditemukan atau belum lunas!" });
    }

    const updated = await prisma.registration.update({
      where: { registrationCode: code },
      include: REG_INCLUDE,
      data: {
        racePack: {
          upsert: {
            create: {
              isRacepackTaken: Boolean(takenStatus),
              racepackTakenAt: takenStatus ? new Date() : null,
            },
            update: {
              isRacepackTaken: Boolean(takenStatus),
              racepackTakenAt: takenStatus ? new Date() : null,
            },
          },
        },
      }
    });

    res.json({ message: "Status Updated!", data: flattenRegistration(updated) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// 3. Statistik Real-time untuk Dashboard RPC
export const getRacepackStats = async (req: Request, res: Response) => {
  try {
    const totalPaid = await prisma.registration.count({ where: { status: "PAID" } });
    const takenCount = await prisma.registration.count({ where: { status: "PAID", racePack: { isRacepackTaken: true } } });

    // --- RINCIAN PER UKURAN KAOS ---
    // Owner mau tahu ukuran mana yang masih tersisa (belum diambil racepack-nya).
    // Hitung total per ukuran & yang sudah diambil per ukuran, lalu selisihnya.
    const [totalBySize, takenBySize] = await Promise.all([
      prisma.registration.groupBy({
        by: ["shirtSize"],
        where: { status: "PAID" },
        _count: { _all: true },
      }),
      prisma.registration.groupBy({
        by: ["shirtSize"],
        where: { status: "PAID", racePack: { isRacepackTaken: true } },
        _count: { _all: true },
      }),
    ]);

    const takenMap = new Map(takenBySize.map((r) => [r.shirtSize, r._count._all]));

    // Urutan ukuran dari terkecil ke terbesar biar rapi di tampilan
    const SIZE_ORDER = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL", "XXXXL"];

    const bySize = totalBySize
      .map((r) => {
        const total = r._count._all;
        const taken = takenMap.get(r.shirtSize) ?? 0;
        return {
          size: r.shirtSize,
          total,
          taken,
          remaining: total - taken, // belum diambil = masih tersisa
        };
      })
      .sort(
        (a, b) => SIZE_ORDER.indexOf(a.size) - SIZE_ORDER.indexOf(b.size)
      );

    res.json({
      total: totalPaid,
      distributed: takenCount,
      remaining: totalPaid - takenCount,
      bySize,
    });
  } catch (error: any) {
    res.status(500).json({ message: "Gagal mengambil statistik." });
  }
};

export const getRecentPickups = async (req: Request, res: Response) => {
  try {
    const raw = await prisma.registration.findMany({
      where: {
        status: "PAID",
        racePack: { isRacepackTaken: true }
      },
      orderBy: { racePack: { racepackTakenAt: 'desc' } },
      take: 10,
      select: {
        registrationCode: true,
        participant: { select: { fullName: true } },
        racePack: { select: { bibNumber: true, racepackTakenAt: true } },
      }
    });

    const recent = raw.map((r: any) => ({
      registrationCode: r.registrationCode,
      fullName: r.participant?.fullName ?? "",
      bibNumber: r.racePack?.bibNumber ?? null,
      racepackTakenAt: r.racePack?.racepackTakenAt ?? null,
    }));

    res.json(recent);
  } catch (error: any) {
    res.status(500).json({ message: "Gagal mengambil data terbaru." });
  }
};

/**
 * ====================================================================
 * TANDAI PAID (RECOVERY MANUAL)
 * Dipakai untuk memulihkan peserta yang SUDAH BAYAR (terbukti di
 * Midtrans) namun statusnya belum PAID di sistem — mis. setelah
 * di-input ulang lewat "Tambah Manual". Idempotent: kalau sudah PAID
 * langsung balik OK. Menugaskan BIB bila belum ada, lalu kirim email.
 * ====================================================================
 */
export const markParticipantPaid = async (req: Request, res: Response) => {
  try {
    const code = req.params.code as string;
    const reg = await prisma.registration.findUnique({
      where: { registrationCode: code },
      include: { participant: true, racePack: true },
    });
    if (!reg) return res.status(404).json({ message: "Registrasi tidak ditemukan" });
    if (reg.status === "PAID") return res.json({ message: "Peserta sudah berstatus PAID", alreadyPaid: true });

    let bibNumber = reg.racePack?.bibNumber ?? null;

    await prisma.$transaction(async (tx) => {
      // Pastikan punya nomor BIB (pakai aturan resmi kategori x gender).
      if (!bibNumber) {
        bibNumber = await generateNextBib(tx, reg.category, reg.participant.gender);
      }

      // Tandai payment terakhir PAID; kalau belum ada payment, buat entri manual.
      const payment = await tx.payment.findFirst({
        where: { registrationId: reg.id },
        orderBy: { createdAt: "desc" },
      });
      if (payment) {
        await tx.payment.update({
          where: { id: payment.id },
          data: { status: "PAID", paidAt: new Date() },
        });
      } else {
        await tx.payment.create({
          data: {
            orderId: `PAY-MANUAL-${reg.registrationCode}-${Date.now()}`,
            registrationId: reg.id,
            originalAmount: reg.priceAmount,
            amount: reg.priceAmount,
            status: "PAID",
            paymentType: "manual_admin_paid",
            paidAt: new Date(),
          },
        });
      }

      await tx.registration.update({
        where: { id: reg.id },
        data: {
          status: "PAID",
          paidAt: new Date(),
          racePack: {
            upsert: {
              create: { bibNumber },
              update: { bibNumber },
            },
          },
        },
      });
    });

    // Best-effort: generate BIB + kirim email. Tidak menggagalkan proses PAID.
    try {
      const bibBuffer = await generateBibImage(reg.registrationCode);
      await sendRegistrationEmail(
        reg.participant.email,
        reg.participant.fullName,
        String(bibNumber || "0000"),
        bibBuffer,
        reg.registrationCode
      );
    } catch (e: any) {
      console.error("[MARK-PAID] Gagal kirim BIB/email:", e.message);
    }

    return res.json({ message: "Peserta berhasil ditandai PAID", registrationCode: reg.registrationCode, bibNumber });
  } catch (err: any) {
    console.error("MARK_PAID_ERROR:", err.message);
    return res.status(500).json({ message: err.message });
  }
};

/**
 * ====================================================================
 * REKONSILIASI PEMBAYARAN MIDTRANS
 * Menyisir semua payment berstatus PENDING (registrasi belum PAID),
 * cek status resmi ke Midtrans, dan settle yang ternyata sudah lunas.
 * Menyelamatkan pembayaran yang webhook-nya telat/terlewat SELAMA
 * registrasinya masih ada. (Orphan yang registrasinya sudah terhapus
 * tidak punya payment row -> harus di-input ulang + Tandai PAID.)
 * ====================================================================
 */
export const reconcilePayments = async (req: Request, res: Response) => {
  try {
    const pendings = await prisma.payment.findMany({
      where: { status: "PENDING", registration: { status: { not: "PAID" } } },
      orderBy: { createdAt: "desc" },
      take: 500,
      select: { orderId: true, registration: { select: { registrationCode: true, participant: { select: { fullName: true } } } } },
    });

    let recovered = 0;
    const details: any[] = [];

    for (const p of pendings) {
      try {
        const statusResponse = await core.transaction.status(p.orderId);
        const paid = await applySettlement(statusResponse);
        if (paid) {
          recovered++;
          details.push({
            orderId: p.orderId,
            registrationCode: p.registration?.registrationCode,
            fullName: p.registration?.participant?.fullName,
          });
        }
      } catch {
        // Transaksi belum ada di Midtrans / belum dibayar / expired -> lewati.
      }
    }

    return res.json({
      message: "Rekonsiliasi selesai",
      checked: pendings.length,
      recovered,
      details,
    });
  } catch (err: any) {
    console.error("RECONCILE_ERROR:", err.message);
    return res.status(500).json({ message: err.message });
  }
};