// server.ts
import 'dotenv/config';
import app from './app';
import cron from 'node-cron';
import prisma from './utils/prisma';

const PORT = Number(process.env.PORT) || 4000;

if (!PORT) {
  console.error('❌ PORT is not defined');
  process.exit(1);
}

/**
 * ====================================================================
 * 1. CRON JOB: HAPUS PENDAFTAR SAMPAH (TIAP 1 MENIT)
 * ====================================================================
 */
cron.schedule('* * * * *', async () => {
  try {
    // Threshold 30 menit (dari 10). Cukup longgar untuk orang yang isi form lambat.
    const threshold = new Date(Date.now() - 30 * 60 * 1000);

    const deleted = await prisma.registration.deleteMany({
      where: {
        // Hanya status pra-bayar yang MEMANG belum pernah masuk alur pembayaran.
        status: { in: ['DRAFT', 'CONFIRMED', 'AGREED_TERMS'] },
        racePack: { is: null },
        updatedAt: { lt: threshold },
        // 🛡️ KRUSIAL: JANGAN hapus kalau sudah ada attempt bayar (Payment row apa pun).
        // Payment.onDelete = Cascade, jadi menghapus registrasi = menghapus payment-nya.
        // VA/transfer/QRIS/retail bisa settle > menit kemudian; kalau row-nya kadung
        // dihapus, webhook Midtrans tidak menemukan payment -> duit masuk tapi data hilang.
        Payment: { none: {} },
      }
    });

    if (deleted.count > 0) {
      console.log(`✅ [CRON-CLEANER] ${deleted.count} sampah pendaftaran (tanpa attempt bayar) dibuang.`);
    }
  } catch (error: any) {
    console.error("❌ [CRON-CLEANER] Error pembersihan database:", error.message);
  }
});

/**
 * ====================================================================
 * 2. CRON JOB: SINKRONISASI HARGA SULTAN (H+1 LUNAS)
 * Jalan otomatis tiap jam 00:00 tengah malam
 * ====================================================================
 */
cron.schedule('0 0 * * *', async () => {
  console.log("⏳ [CRON-PRICE] Memulai sinkronisasi harga fase (H+1)...");

  try {
    // 1. Ambil Config Pusat (Harga Sakti dari Dashboard lu)
    const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
    if (!config) return console.error("❌ [CRON-PRICE] Config Pusat gak ketemu!");

    // 2. Batas waktu (Yang lunas sebelum hari ini / > 24 jam)
    const oneDayAgo = new Date();
    oneDayAgo.setDate(oneDayAgo.getDate() - 1);

    // 3. Cari peserta PAID yang bayarnya udah lewat sehari
    const participants = await prisma.registration.findMany({
      where: {
        status: "PAID",
        paidAt: { lt: oneDayAgo },
      }
    });

    let updatedCount = 0;

    for (const reg of participants) {
      let targetPrice = reg.priceAmount;

      // Cek kategori dan ambil harga aslinya dari SystemConfig
      if (reg.priceCategory === "Early Bird") targetPrice = config.priceEarlyBird;
      else if (reg.priceCategory === "Presale") targetPrice = config.pricePresale;
      else if (reg.priceCategory === "Normal") targetPrice = config.priceNormal;

      // Update cuma kalau harganya belum sinkron biar hemat query
      if (reg.priceAmount !== targetPrice) {
        await prisma.$transaction([
          prisma.registration.update({
            where: { id: reg.id },
            data: { priceAmount: targetPrice }
          }),
          prisma.payment.updateMany({
            where: { registrationId: reg.id, status: "PAID" },
            data: { amount: targetPrice }
          })
        ]);
        updatedCount++;
      }
    }

    if (updatedCount > 0) {
      console.log(`✅ [CRON-PRICE] ${updatedCount} data berhasil disinkronkan ke harga fase.`);
    }
  } catch (error: any) {
    console.error("❌ [CRON-PRICE] Error sinkronisasi harga:", error.message);
  }
});

/**
 * ====================================================================
 * START SERVER
 * ====================================================================
 */
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server Djoeang running on port ${PORT}`);
});

// Keep-alive sedikit di atas idle timeout load balancer Render (~60 dtk),
// supaya koneksi gak diputus server duluan -> gak muncul 502 acak.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// Jangan biarkan 1 error tak tertangkap mematikan seluruh server.
process.on('unhandledRejection', (reason: any) => {
  console.error('❌ [UNHANDLED_REJECTION]', reason?.message || reason);
});

// Redeploy di Render kirim SIGTERM: selesaikan request yang lagi jalan
// (mis. user lagi bayar) dulu, baru tutup koneksi DB.
const shutdown = (signal: string) => {
  console.log(`${signal} diterima, menutup server dengan aman...`);
  server.close(async () => {
    await prisma.$disconnect().catch(() => {});
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10_000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));