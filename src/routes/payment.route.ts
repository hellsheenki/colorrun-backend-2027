import { Router } from "express";
import { processPayment, validateCoupon, verifyPayment } from "../controllers/payment.controller";
import { handleMidtransWebhook } from "../controllers/webhook.controller";
import { rateLimit } from "../middlewares/rateLimit";

const router = Router();

// Limiter ketat untuk endpoint yang mahal / rawan spam.
// /notification (webhook Midtrans) sengaja TIDAK dilimit.
const writeLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  message: "Tenang bro, jangan buru-buru. Tunggu sebentar lalu coba lagi.",
});

router.post("/process", writeLimiter, processPayment);
router.post("/notification", handleMidtransWebhook);
// Di-poll halaman success; dilimit longgar (throttle ke Midtrans ada di service).
const verifyLimiter = rateLimit({ windowMs: 60_000, max: 60 });
router.post("/verify", verifyLimiter, verifyPayment);

router.post("/validate-coupon", writeLimiter, validateCoupon);

export default router;