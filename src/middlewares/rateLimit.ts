import { Request, Response, NextFunction } from "express";

/**
 * RATE LIMITER IN-MEMORY (tanpa dependency)
 * -----------------------------------------------------------
 * Fixed-window per-IP. Mencegah 1 IP membanjiri server (spam
 * daftar, brute force, atau serangan high-traffic sederhana).
 *
 * Catatan: state disimpan di memori proses. Untuk 1 instance
 * server ini sudah cukup. Kalau nanti scale ke banyak instance,
 * ganti store-nya ke Redis.
 */
interface Bucket {
  count: number;
  resetAt: number;
}

interface RateLimitOptions {
  windowMs: number; // panjang jendela waktu
  max: number; // maksimum request per jendela per IP
  message?: string;
}

function getClientIp(req: Request): string {
  // Render ada di belakang Cloudflare: CF-Connecting-IP diisi Cloudflare
  // sendiri (gak bisa dipalsukan client), jadi paling akurat kalau ada.
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.length > 0) return cf.trim();
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    return fwd.split(",")[0].trim();
  }
  return req.ip || req.socket.remoteAddress || "unknown";
}

// Batas jumlah IP yang dilacak per limiter, biar memori gak jebol
// kalau dibanjiri IP acak.
const MAX_TRACKED_IPS = 50_000;

export function rateLimit(opts: RateLimitOptions) {
  const { windowMs, max, message } = opts;
  const store = new Map<string, Bucket>();

  // Bersihkan bucket kadaluarsa berkala biar memori gak bengkak
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of store) {
      if (now > bucket.resetAt) store.delete(key);
    }
  }, windowMs);
  // Jangan biarkan interval menahan proses tetap hidup
  if (typeof sweeper.unref === "function") sweeper.unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const key = getClientIp(req);
    const now = Date.now();
    let bucket = store.get(key);

    if (!bucket || now > bucket.resetAt) {
      if (!bucket && store.size >= MAX_TRACKED_IPS) store.clear();
      bucket = { count: 0, resetAt: now + windowMs };
      store.set(key, bucket);
    }

    bucket.count++;

    const remaining = Math.max(0, max - bucket.count);
    res.setHeader("X-RateLimit-Limit", String(max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (bucket.count > max) {
      const retryAfter = Math.ceil((bucket.resetAt - now) / 1000);
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({
        message: message || "Terlalu banyak request, coba lagi sebentar ya.",
      });
    }

    next();
  };
}
