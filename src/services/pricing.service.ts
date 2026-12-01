import dayjs from "dayjs";
import { getSystemConfig } from "../utils/configCache";

export async function getPricing() {
  const today = dayjs();

  // 1. Ambil data komando dari Database (ID 1) via cache
  const config = await getSystemConfig();

  if (!config) {
    throw new Error("SYSTEM_CONFIG_NOT_FOUND");
  }

  const {
    priceEarlyBird, earlyBirdStart, earlyBirdEnd,
    pricePresale, presaleStart, presaleEnd,
    priceNormal, normalStart, normalEnd,
    serviceFee
  } = config;

  // Helper biar kodingan gak kotor (Check Range Tanggal)
  const isWithin = (start: Date, end: Date) => 
    today.isAfter(dayjs(start).subtract(1, "second")) && 
    today.isBefore(dayjs(end).add(1, "second"));

  // 2. Logic Fase 1: Early Bird
  if (isWithin(earlyBirdStart, earlyBirdEnd)) {
    return {
      priceCategory: "early_bird",
      priceAmount: priceEarlyBird + serviceFee,
      basePrice: priceEarlyBird,
      fee: serviceFee
    };
  }

  // 3. Logic Fase 2: Presale
  if (isWithin(presaleStart, presaleEnd)) {
    return {
      priceCategory: "presale",
      priceAmount: pricePresale + serviceFee,
      basePrice: pricePresale,
      fee: serviceFee
    };
  }

  // 4. Logic Fase 3: Normal
  if (isWithin(normalStart, normalEnd)) {
    return {
      priceCategory: "normal",
      priceAmount: priceNormal + serviceFee,
      basePrice: priceNormal,
      fee: serviceFee
    };
  }

  // 5. Kalo di luar semua range itu
  throw new Error("REGISTRATION_CLOSED");
}