import { Request, Response } from "express";
import { createMidtransSnap, PUBLIC_PAYMENT_ERRORS } from "../services/payment.service";
import { applyCouponService } from "../services/coupon.service";
import { verifyAndReconcile } from "../services/settlement.service";
import { getPricing } from "../services/pricing.service";

// Error yang dikenal diteruskan apa adanya (frontend butuh kodenya),
// sisanya diganti pesan generik supaya detail internal gak kebaca di F12.
function publicMessage(err: any, fallback: string) {
  return PUBLIC_PAYMENT_ERRORS.has(err?.message) ? err.message : fallback;
}

/* ===== VERIFY PAYMENT (dipanggil halaman success, tanya langsung ke Midtrans) ===== */
export async function verifyPayment(req: Request, res: Response) {
  try {
    const { registration_code, order_id } = req.body || {};
    if (!registration_code) return res.status(400).json({ message: "registration_code wajib" });
    const result = await verifyAndReconcile(
      String(registration_code),
      typeof order_id === "string" ? order_id : undefined
    );
    res.json(result); // { status: "PAID" | "PAYMENT_PENDING" | ..., transactionStatus }
  } catch (err: any) {
    if (err.message === "REGISTRATION_NOT_FOUND") return res.status(404).json({ message: err.message });
    console.error("VERIFY_PAYMENT_ERROR:", err.message);
    res.status(500).json({ message: "Gagal cek status pembayaran" });
  }
}

/* ================= CREATE PAYMENT ================= */
export async function processPayment(req: Request, res: Response) {
  try {
    const { registration_code, coupon_code } = req.body || {};
    const result = await createMidtransSnap(
      String(registration_code || ""),
      typeof coupon_code === "string" ? coupon_code : undefined
    );
    res.json(result); // Ngirim { token, orderId } ke frontend
  } catch (err: any) {
    const known = PUBLIC_PAYMENT_ERRORS.has(err?.message);
    if (!known) console.error("PROCESS_PAYMENT_ERROR:", err.message);
    res.status(known ? 400 : 502).json({
      message: publicMessage(err, "Gagal terhubung ke Midtrans, coba lagi sebentar ya."),
    });
  }
}

export async function validateCoupon(req: Request, res: Response) {
  try {
    const { code } = req.body || {};
    if (!code || typeof code !== "string") throw new Error("KUPON_TIDAK_DITEMUKAN");
    // Nominal diambil dari harga tiket server, BUKAN dari body (bisa dimanipulasi).
    const { basePrice } = await getPricing();
    const result = await applyCouponService(code, basePrice);
    res.json({ discount: result.discount, finalAmount: result.finalAmount, code: result.coupon.code });
  } catch (err: any) {
    res.status(400).json({ message: publicMessage(err, "Kupon tidak valid") });
  }
}
