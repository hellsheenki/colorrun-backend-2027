import prisma from "../utils/prisma";
import { getSystemConfig } from "../utils/configCache";

// priceCategory di DB tidak seragam (getPricing: "early_bird", inject: "EARLY_BIRD",
// data lama: "Early Bird"), jadi tiap tier dicocokkan ke semua variannya.
const TIER_VARIANTS: Record<string, string[]> = {
  early_bird: ["early_bird", "EARLY_BIRD", "Early Bird"],
  presale: ["presale", "PRESALE", "Presale"],
  normal: ["normal", "NORMAL", "Normal"],
};

// Hitungan PAID per tier di-cache sebentar biar gak count() tiap request saat ramai.
const countCache = new Map<string, { value: number; at: number }>();
const COUNT_TTL_MS = 10_000;

async function countPaidInTier(tier: string): Promise<number> {
  const hit = countCache.get(tier);
  if (hit && Date.now() - hit.at < COUNT_TTL_MS) return hit.value;
  const value = await prisma.registration.count({
    where: { status: "PAID", priceCategory: { in: TIER_VARIANTS[tier] ?? [tier] } },
  });
  countCache.set(tier, { value, at: Date.now() });
  return value;
}

/**
 * true = masih ada slot di tier ini. Kuota 0 = unlimited.
 * Yang dihitung cuma yang PAID, supaya pendaftar yang kabur di tengah jalan
 * tidak "mengunci" slot orang lain.
 */
export async function checkTierQuota(tier: string, config?: any): Promise<boolean> {
  const cfg = config ?? (await getSystemConfig());
  if (!cfg) return true;
  const quota =
    tier === "early_bird" ? cfg.quotaEarlyBird :
    tier === "presale" ? cfg.quotaPresale :
    tier === "normal" ? cfg.quotaNormal : 0;
  if (!quota || quota <= 0) return true;
  return (await countPaidInTier(tier)) < quota;
}
