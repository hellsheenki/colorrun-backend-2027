import { Request, Response, NextFunction } from "express";
import { createHmac, timingSafeEqual } from "crypto";

/**
 * AUTH ADMIN BERBASIS TOKEN
 * -----------------------------------------------------------
 * Dulu password admin disimpan di NEXT_PUBLIC_ADMIN_PASSWORD -> ikut
 * ke-bundle ke JS frontend -> siapa pun bisa baca lewat F12.
 * Sekarang password HANYA ada di backend (ADMIN_USERNAME/ADMIN_PASSWORD).
 * Login -> backend balikin token bertanda tangan HMAC (berlaku 12 jam).
 * Frontend cuma nyimpen token itu, bukan password.
 *
 * Token dikirim lewat header `x-admin-password` (nama lama dipertahankan
 * supaya semua komponen admin tetap jalan) atau `Authorization: Bearer`.
 * Ganti ADMIN_PASSWORD = semua token lama otomatis tidak berlaku.
 */
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function getSecret(): string {
  return process.env.ADMIN_TOKEN_SECRET || `${process.env.ADMIN_PASSWORD}::${process.env.MIDTRANS_SERVER_KEY}`;
}

function sign(payload: string): string {
  return createHmac("sha256", getSecret()).update(payload).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function issueAdminToken(): { token: string; expiresAt: number } {
  const expiresAt = Date.now() + TOKEN_TTL_MS;
  const payload = Buffer.from(JSON.stringify({ role: "admin", exp: expiresAt })).toString("base64url");
  return { token: `${payload}.${sign(payload)}`, expiresAt };
}

export function verifyAdminToken(token: string | undefined): boolean {
  if (!token || !process.env.ADMIN_PASSWORD) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature || !safeEqual(signature, sign(payload))) return false;
  try {
    const { exp } = JSON.parse(Buffer.from(payload, "base64url").toString());
    return typeof exp === "number" && Date.now() < exp;
  } catch {
    return false;
  }
}

function extractToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7);
  const legacy = req.headers["x-admin-password"];
  return typeof legacy === "string" ? legacy : undefined;
}

export const adminAuth = (req: Request, res: Response, next: NextFunction) => {
  if (verifyAdminToken(extractToken(req))) return next();
  res.status(401).json({ message: "AKSES DITOLAK: Sesi admin tidak valid / kedaluwarsa. Login ulang." });
};

/* ================= LOGIN (POST /api/v1/admin/login) ================= */
export const adminLogin = (req: Request, res: Response) => {
  const { username, password } = req.body || {};
  const expectedUser = process.env.ADMIN_USERNAME;
  const expectedPass = process.env.ADMIN_PASSWORD;

  if (!expectedPass) {
    return res.status(500).json({ message: "ADMIN_PASSWORD belum diset di server." });
  }

  const userOk = !expectedUser || safeEqual(String(username ?? "").trim(), expectedUser);
  const passOk = safeEqual(String(password ?? "").trim(), expectedPass);

  if (!userOk || !passOk) {
    return res.status(401).json({ message: "Username atau Password salah!" });
  }

  return res.json(issueAdminToken());
};

/* ================= CEK SESI (GET /api/v1/admin/session) ================= */
export const adminSession = (req: Request, res: Response) => {
  res.json({ valid: verifyAdminToken(extractToken(req)) });
};
