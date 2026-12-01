import cron from "node-cron";
import prisma from "../utils/prisma";

// JADWAL: Jalan otomatis tiap jam 00:00 tengah malam
export const startPriceFixerJob = () => {
  cron.schedule("0 0 * * *", async () => {
    console.log("⏳ [CRON] Memulai pembersihan data & sinkronisasi harga (H+1)...");

    try {
      // 1. Ambil Config Pusat (Harga Sakti)
      const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
      if (!config) return console.error("❌ [CRON] Config ID 1 gak ketemu!");

      // 2. Tentukan batas waktu (24 jam yang lalu)
      const oneDayAgo = new Date();
      oneDayAgo.setDate(oneDayAgo.getDate() - 1);

      // 3. Cari peserta PAID yang bayarnya udah lewat 24 jam
      // dan nominalnya belum sinkron sama Config Pusat
      const participants = await prisma.registration.findMany({
        where: {
          status: "PAID",
          paidAt: { lte: oneDayAgo }, // Yang bayar kemarin atau sebelumnya
        }
      });

      let updatedCount = 0;

      for (const reg of participants) {
        let targetPrice = reg.priceAmount;

        // Tentukan harga target dari SystemConfig
        if (reg.priceCategory === "Early Bird") targetPrice = config.priceEarlyBird;
        else if (reg.priceCategory === "Presale") targetPrice = config.pricePresale;
        else if (reg.priceCategory === "Normal") targetPrice = config.priceNormal;

        // Kalau harganya emang beda, baru kita update (biar gak boros query)
        if (reg.priceAmount !== targetPrice) {
          await prisma.$transaction([
            prisma.registration.update({
              where: { id: reg.id },
              data: { priceAmount: targetPrice }
            }),
            // Update juga di tabel Payment biar laporan keuangan sinkron!
            prisma.payment.updateMany({
              where: { registrationId: reg.id, status: "PAID" },
              data: { amount: targetPrice }
            })
          ]);
          updatedCount++;
        }
      }

      console.log(`✅ [CRON] Selesai! ${updatedCount} data peserta berhasil disinkronkan harganya.`);
    } catch (error: any) {
      console.error("❌ [CRON] Error saat eksekusi:", error.message);
    }
  });
};