import midtransClient from "midtrans-client";
import prisma from "../utils/prisma";
import { sendRegistrationEmail } from "./email.service";
import { generateBibImage } from "./bib-generator.service";

// CoreApi dipakai untuk cek status transaksi & verifikasi notifikasi.
const core: any = new midtransClient.CoreApi({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === "true",
  serverKey: process.env.MIDTRANS_SERVER_KEY as string,
  clientKey: process.env.MIDTRANS_CLIENT_KEY as string,
});

export { core };

/**
 * Tandai pembayaran LUNAS berdasarkan status response Midtrans.
 * Dipakai bersama oleh webhook DAN endpoint verify -> IDEMPOTENT
 * (kalau sudah PAID, langsung return tanpa kirim email ulang).
 * Return: true kalau (sudah/menjadi) PAID.
 */
export async function applySettlement(statusResponse: any): Promise<boolean> {
  const { order_id, transaction_status, fraud_status } = statusResponse || {};
  if (!order_id) return false;

  const isSuccess =
    transaction_status === "settlement" ||
    (transaction_status === "capture" && fraud_status === "accept");
  if (!isSuccess) return false;

  const payment = await prisma.payment.findUnique({
    where: { orderId: order_id },
    include: { registration: { include: { participant: true, racePack: true } } },
  });
  // 🚨 ORPHAN GUARD: lunas di Midtrans tapi tidak ada payment di DB.
  // Biasanya karena registrasi kadung terhapus cleaner sebelum settle.
  // JANGAN diam — log keras dg data yang cukup untuk reconcile manual.
  // order_id berformat "DCR-<registrationCode>-<timestamp>", jadi regCode bisa diambil.
  if (!payment) {
    const regCode = String(order_id).split("-").slice(1, -1).join("-");
    console.error(
      `🚨 [SETTLE-ORPHAN] LUNAS tapi payment TIDAK ADA di DB. ` +
      `order_id=${order_id} regCode=${regCode} gross=${statusResponse.gross_amount ?? "-"}. ` +
      `Butuh input ulang manual + tandai PAID.`
    );
    return false;
  }

  // Sudah diproses -> jangan kirim email/BIB dua kali.
  if (payment.status === "PAID") return true;

  // --- Update DB (Payment + Registration + kuota kupon) ---
  // Webhook & polling /verify bisa datang BERSAMAAN untuk order yang sama.
  // updateMany bersyarat "status != PAID" = kunci atomik: cuma 1 proses yang
  // menang (count 1), sisanya dapat count 0 dan berhenti -> email & kupon gak dobel.
  const won = await prisma.$transaction(async (tx) => {
    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: { not: "PAID" } },
      data: { status: "PAID", paidAt: new Date(), paymentType: statusResponse.payment_type ?? undefined },
    });
    if (claimed.count === 0) return false;

    await tx.registration.update({
      where: { id: payment.registrationId },
      data: {
        status: "PAID",
        priceAmount: payment.amount,
        couponCode: payment.couponCode,
        paidAt: new Date(),
      },
    });

    if (payment.couponCode) {
      // updateMany: kupon yang sudah dihapus admin tidak menggagalkan settle.
      await tx.coupon.updateMany({
        where: { code: payment.couponCode },
        data: { usedCount: { increment: 1 } },
      });
    }
    return true;
  });

  if (!won) return true; // proses lain sudah men-settle & kirim email

  // --- Generate BIB & kirim email (best-effort, tidak menggagalkan settle) ---
  // Tidak di-await: webhook Midtrans harus cepat dibalas 200, dan halaman
  // success gak perlu nunggu render BIB + kirim email selesai.
  const reg = payment.registration;
  void (async () => {
    try {
      const bibBuffer = await generateBibImage(reg.registrationCode);
      await sendRegistrationEmail(
        reg.participant.email,
        reg.participant.fullName,
        String(reg.racePack?.bibNumber || "0000"),
        bibBuffer,
        reg.registrationCode
      );
      console.log(`✅ [SETTLE] Email & BIB terkirim ke ${reg.participant.email}`);
    } catch (e: any) {
      console.error(`❌ [SETTLE] Gagal kirim BIB/email (${reg.registrationCode}):`, e.message);
    }
  })();

  return true;
}

// Halaman success nge-poll /verify tiap beberapa detik. Kalau ratusan user
// barengan, tiap poll = 1 request ke API Midtrans. Throttle per registrasi
// supaya Midtrans dicek maksimal 1x per VERIFY_MIN_INTERVAL_MS.
const lastVerifyAt = new Map<string, number>();
const VERIFY_MIN_INTERVAL_MS = 4_000;
setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [k, t] of lastVerifyAt) if (t < cutoff) lastVerifyAt.delete(k);
}, 60_000).unref();

/**
 * Verifikasi AKTIF ke Midtrans untuk 1 registrasi lalu reconcile DB.
 * Dipanggil frontend halaman success -> tidak perlu menunggu webhook.
 * Return status registrasi terkini.
 */
export async function verifyAndReconcile(
  registrationCode: string,
  orderId?: string
): Promise<{ status: string; transactionStatus?: string }> {
  const reg = await prisma.registration.findUnique({
    where: { registrationCode },
    select: { id: true, status: true },
  });
  if (!reg) throw new Error("REGISTRATION_NOT_FOUND");
  if (reg.status === "PAID") return { status: "PAID" };

  // Pakai order_id dari redirect Midtrans kalau ada & memang milik registrasi ini,
  // kalau tidak ambil payment PENDING terbaru.
  const payment =
    (orderId &&
      (await prisma.payment.findFirst({ where: { orderId, registrationId: reg.id } }))) ||
    (await prisma.payment.findFirst({
      where: { registrationId: reg.id },
      orderBy: { createdAt: "desc" },
    }));
  if (!payment) return { status: reg.status };

  const last = lastVerifyAt.get(payment.orderId) ?? 0;
  if (Date.now() - last < VERIFY_MIN_INTERVAL_MS) {
    return { status: reg.status, transactionStatus: "pending" };
  }
  lastVerifyAt.set(payment.orderId, Date.now());

  let transactionStatus: string | undefined;
  try {
    const statusResponse = await core.transaction.status(payment.orderId);
    transactionStatus = statusResponse.transaction_status;
    await applySettlement(statusResponse);
  } catch (e: any) {
    // Transaksi belum ada di Midtrans / belum dibayar -> biarkan status apa adanya.
    transactionStatus = "not_found";
  }

  const updated = await prisma.registration.findUnique({
    where: { id: reg.id },
    select: { status: true },
  });
  return { status: updated?.status ?? reg.status, transactionStatus };
}
