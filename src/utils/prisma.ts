import { PrismaClient } from "@prisma/client";

/**
 * SINGLETON PRISMA CLIENT
 * -----------------------------------------------------------
 * Cukup SATU koneksi pool untuk seluruh aplikasi. Kalau tiap
 * file bikin `new PrismaClient()` sendiri, tiap instance buka
 * pool koneksi terpisah -> koneksi DB cepat habis pas high
 * traffic -> query nge-hang -> web lemot.
 *
 * Pola `globalThis` mencegah pembuatan instance ganda saat
 * hot-reload (ts-node-dev --respawn) di mode development.
 */
const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

/**
 * POOL KONEKSI UNTUK TRAFFIC RAMAI
 * Default Prisma: connection_limit = (2 x CPU) + 1 (di Render kecil cuma ~3)
 * dan pool_timeout 10 dtk. Pas ratusan orang daftar barengan, request antre
 * nunggu koneksi lalu gagal "Timed out fetching a new connection" (P2024).
 * Kita naikkan default-nya, TAPI hanya kalau DATABASE_URL belum mengaturnya
 * sendiri. Jangan kegedean: MySQL Hostinger shared membatasi koneksi per user.
 */
function withPoolDefaults(url: string | undefined): string | undefined {
  if (!url) return url;
  try {
    const u = new URL(url);
    if (!u.searchParams.has("connection_limit")) {
      u.searchParams.set("connection_limit", process.env.DB_CONNECTION_LIMIT || "10");
    }
    if (!u.searchParams.has("pool_timeout")) u.searchParams.set("pool_timeout", "30");
    if (!u.searchParams.has("connect_timeout")) u.searchParams.set("connect_timeout", "15");
    return u.toString();
  } catch {
    return url;
  }
}

const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ["error"],
    datasources: { db: { url: withPoolDefaults(process.env.DATABASE_URL) } },
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

export default prisma;
