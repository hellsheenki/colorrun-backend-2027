import prisma from "./prisma";

/**
 * CACHE SYSTEM CONFIG
 * -----------------------------------------------------------
 * SystemConfig (id=1) hampir tidak pernah berubah, tapi dibaca
 * di HAMPIR SEMUA request (pricing, maintenance guard, status
 * yang di-poll frontend). Nge-hit DB tiap request = beban sia-sia
 * saat high traffic. Kita cache di memori dengan TTL pendek.
 *
 * Saat admin mengubah config, panggil invalidateConfigCache()
 * supaya perubahan langsung kebaca.
 */
type SystemConfig = Awaited<
  ReturnType<typeof prisma.systemConfig.findUnique>
>;

let cached: SystemConfig | null = null;
let cachedAt = 0;
const TTL_MS = 30_000; // 30 detik

export async function getSystemConfig(): Promise<SystemConfig> {
  const now = Date.now();
  if (cached && now - cachedAt < TTL_MS) {
    return cached;
  }

  const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
  cached = config;
  cachedAt = now;
  return config;
}

export function invalidateConfigCache() {
  cached = null;
  cachedAt = 0;
}
