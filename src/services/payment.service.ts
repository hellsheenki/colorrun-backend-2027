import midtransClient from "midtrans-client";
import prisma from "../utils/prisma";
import { applyCouponService } from "./coupon.service";
import { getPricing } from "./pricing.service";
import { checkTierQuota } from "./quota.service";
import { core, applySettlement } from "./settlement.service";

const snap = new midtransClient.Snap({
  isProduction: process.env.MIDTRANS_IS_PRODUCTION === 'true',
  serverKey: process.env.MIDTRANS_SERVER_KEY as string,
  clientKey: process.env.MIDTRANS_CLIENT_KEY as string,
});

// --- AUTO NOTIFICATION URL (biar pembayaran ke-detect otomatis) ---
// Selama ini status baru jadi PAID kalau admin klik "Rekonsiliasi", karena
// Midtrans nggak tau harus nembak webhook ke mana (Payment Notification URL
// di dashboard kosong). Di sini kita APPEND URL webhook backend langsung dari
// kode lewat header `X-Append-Notification`, jadi TIAP transaksi otomatis
// dikirimi notifikasi settlement -> handleMidtransWebhook jalan -> PAID kebaca
// sendiri tanpa rekonsiliasi manual.
// PENTING: URL ini harus BACKEND (mis. djoeang-backend.onrender.com), BUKAN
// domain frontend colorrun.djoeangfunrun.id. Set lewat env BACKEND_URL; di Render
// otomatis tersedia sebagai RENDER_EXTERNAL_URL.
const BACKEND_URL = (process.env.BACKEND_URL || process.env.RENDER_EXTERNAL_URL || "")
  .trim()
  .replace(/\/$/, "");
if (BACKEND_URL) {
  try {
    const notifUrl = `${BACKEND_URL}/api/v1/webhook/notification`;
    (snap as any).httpClient.http_client.defaults.headers.common["X-Append-Notification"] = notifUrl;
    console.log(`🔔 [MIDTRANS] Notification URL di-append otomatis: ${notifUrl}`);
  } catch (e: any) {
    console.error("⚠️ [MIDTRANS] Gagal set notification URL otomatis:", e.message);
  }
} else {
  console.warn(
    "⚠️ [MIDTRANS] BACKEND_URL/RENDER_EXTERNAL_URL belum di-set. " +
    "Webhook otomatis nonaktif -> pembayaran cuma ke-detect via Rekonsiliasi manual. " +
    "Set BACKEND_URL=https://<domain-backend> di env."
  );
}

// URL frontend untuk redirect balik setelah bayar (halaman success auto-verify).
const FRONTEND_URL = (process.env.FRONTEND_URL || "https://colorrun.djoeangfunrun.id")
  .trim()
  .replace(/\/$/, "");

// Snap token Midtrans berlaku 24 jam. Kalau user klik "Bayar" lagi (refresh,
// popup ketutup, dll) dengan nominal & kupon yang sama, pakai token lama aja:
// hemat request ke Midtrans + gak numpuk VA/QRIS dobel yang bikin user bingung.
const SNAP_TOKEN_REUSE_MS = 20 * 60 * 60 * 1000;

// Error yang aman & berguna ditampilkan ke user. Selain ini -> pesan generik
// (jangan bocorin detail internal Midtrans/Prisma ke browser).
export const PUBLIC_PAYMENT_ERRORS = new Set([
  "REGISTRATION_NOT_FOUND", "ALREADY_PAID", "KUPON_TIDAK_VALID", "KUPON_TIDAK_DITEMUKAN",
  "KUPON_BELUM_BISA_DIGUNAKAN", "KUPON_SUDAH_KADALUARSA", "KUOTA_KUPON_HABIS",
  "REGISTRATION_CLOSED", "QUOTA_FULL", "BIB_BELUM_ADA",
]);

export function getFinishUrl() {
  // Tanpa query string: Midtrans sendiri yang menambahkan ?order_id=...,
  // halaman success membaca kode registrasi dari order_id itu.
  return `${FRONTEND_URL}/payment/success/`;
}

/**
 * Cek ke Midtrans apakah order lama masih bisa dibayar pakai token yang sama.
 * - 404 (user belum pilih metode) / pending -> true (token bisa dipakai lagi)
 * - settlement/capture -> "PAID" (langsung settle, jangan bikin tagihan baru)
 * - expire/cancel/deny/failure -> tandai payment-nya, return false (bikin baru)
 */
async function isOrderStillPayable(orderId: string): Promise<boolean | "PAID"> {
  try {
    const st = await core.transaction.status(orderId);
    if (await applySettlement(st)) return "PAID";
    if (st.transaction_status === "pending") return true;
    const dead: Record<string, "EXPIRED" | "FAILED"> = {
      expire: "EXPIRED", cancel: "FAILED", deny: "FAILED", failure: "FAILED",
    };
    const mapped = dead[st.transaction_status];
    if (mapped) {
      await prisma.payment.updateMany({ where: { orderId, status: "PENDING" }, data: { status: mapped } });
    }
    return false;
  } catch (e: any) {
    // midtrans-client melempar error utk 404 = transaksi belum pernah di-charge.
    const code = String(e?.ApiResponse?.status_code ?? e?.httpStatusCode ?? "");
    return code === "404";
  }
}

export async function createMidtransSnap(registrationCode: string, couponCode?: string) {
  if (!registrationCode) throw new Error("REGISTRATION_NOT_FOUND");
  const reg = await prisma.registration.findUnique({
    where: { registrationCode },
    include: { participant: true, racePack: true },
  });
  if (!reg) throw new Error("REGISTRATION_NOT_FOUND");
  if (reg.status === "PAID") throw new Error("ALREADY_PAID");
  if (!reg.racePack?.bibNumber) throw new Error("BIB_BELUM_ADA");

  const currentPricing = await getPricing(); 
  const serviceFee = currentPricing.fee;
  const ticketPrice = currentPricing.basePrice; 

  if (!(await checkTierQuota(currentPricing.priceCategory))) throw new Error("QUOTA_FULL");

  // Kupon dihitung lewat service yang sama dgn validasi (FIXED/PERCENT + kuota + periode).
  const normalizedCoupon = couponCode ? couponCode.toUpperCase().trim() : "";
  let discountAmount = 0;
  if (normalizedCoupon) {
    const couponRes = await applyCouponService(normalizedCoupon, ticketPrice);
    discountAmount = couponRes.discount;
  }

  const finalTotalAmount = (ticketPrice - discountAmount) + serviceFee;
  if (finalTotalAmount < 1) throw new Error("KUPON_TIDAK_VALID");

  const lastPending = await prisma.payment.findFirst({
    where: { registrationId: reg.id, status: "PENDING", snapToken: { not: null } },
    orderBy: { createdAt: "desc" },
  });
  if (
    lastPending &&
    lastPending.amount === finalTotalAmount &&
    (lastPending.couponCode || "") === normalizedCoupon &&
    Date.now() - lastPending.createdAt.getTime() < SNAP_TOKEN_REUSE_MS
  ) {
    const reusable = await isOrderStillPayable(lastPending.orderId);
    if (reusable === "PAID") throw new Error("ALREADY_PAID");
    if (reusable) return { token: lastPending.snapToken as string, orderId: lastPending.orderId };
  }

  const orderId = `DCR-${reg.registrationCode}-${Date.now()}`; // Prefix DCR (Djoeang Color Run)

  const parameter = {
    transaction_details: { order_id: orderId, gross_amount: finalTotalAmount },
    item_details: [
      { id: 'TICKET', price: ticketPrice, quantity: 1, name: `Djoeang Color Run 2027 - Tiket Lari` },
      { id: 'FEE', price: serviceFee, quantity: 1, name: 'Service Fee' },
      ...(discountAmount > 0 ? [{ id: 'DISC', price: -discountAmount, quantity: 1, name: `Promo: ${normalizedCoupon}`.slice(0, 50) }] : [])
    ],
    customer_details: { first_name: reg.participant.fullName, email: reg.participant.email, phone: reg.participant.whatsapp },
    // Setelah bayar (termasuk metode redirect e-wallet/VA), user dibalikin ke
    // halaman success yang otomatis verify status ke Midtrans.
    callbacks: { finish: getFinishUrl() },
  };

  const transaction = await snap.createTransaction(parameter);

  await prisma.$transaction([
    prisma.registration.update({
      where: { id: reg.id },
      data: {
        priceAmount: finalTotalAmount,
        couponCode: normalizedCoupon || null,
        status: "PAYMENT_PENDING",
      }
    }),
    prisma.payment.create({
      data: {
        orderId,
        registrationId: reg.id,
        originalAmount: currentPricing.priceAmount,
        amount: finalTotalAmount,
        discountAmount: discountAmount,
        couponCode: normalizedCoupon || null,
        status: "PENDING",
        snapToken: transaction.token,
      },
    })
  ]);

  return { token: transaction.token, orderId };
}
