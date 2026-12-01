import { Request, Response } from "express";
import { core, applySettlement } from "../services/settlement.service";

export async function handleMidtransWebhook(req: Request, res: Response) {
  try {
    // 1. Verifikasi notifikasi ke Midtrans (dapat status resmi)
    if (!req.body?.order_id) return res.status(400).json({ message: "INVALID_NOTIFICATION" });
    const statusResponse = await core.transaction.notification(req.body);
    const { order_id } = statusResponse;

    // 2. Tandai lunas kalau settlement (logika dibagi dgn endpoint verify, idempotent)
    const paid = await applySettlement(statusResponse);
    if (paid) {
      console.log(`💰 [WEBHOOK] Pembayaran diproses: ${order_id}`);
    }

    // Selalu balas 200 agar Midtrans tidak retry terus.
    return res.status(200).json({ status: "OK" });
  } catch (err: any) {
    // Notif palsu/order tak dikenal -> Midtrans balas 404 saat diverifikasi.
    // Balas 200 biar tidak di-retry terus; notif asli yang gagal karena
    // gangguan sementara tetap dapat 500 supaya Midtrans retry.
    const code = String(err?.ApiResponse?.status_code ?? err?.httpStatusCode ?? "");
    if (code === "404") return res.status(200).json({ status: "IGNORED" });
    console.error("❌ [WEBHOOK] Global Error:", err.message);
    return res.status(500).json({ message: "WEBHOOK_ERROR" });
  }
}
