import prisma from "../utils/prisma";

export async function applyCouponService(code: string, amount: number) {
  const coupon = await prisma.coupon.findUnique({
    where: { code: code.toUpperCase().trim() },
  });

  // 1. Cek keberadaan & status aktif
  if (!coupon || !coupon.isActive) {
    throw new Error("KUPON_TIDAK_DITEMUKAN");
  }

  const now = new Date();

  // 2. Cek Waktu Mulai (startDate)
  if (now < new Date(coupon.startDate)) {
    throw new Error("KUPON_BELUM_BISA_DIGUNAKAN");
  }

  // 3. Cek Waktu Kadaluarsa (endDate) - Dulu expiredAt
  if (coupon.endDate && now > new Date(coupon.endDate)) {
    throw new Error("KUPON_SUDAH_KADALUARSA");
  }

  // 4. Cek Kuota (maxUsage)
  if (coupon.maxUsage && coupon.usedCount >= coupon.maxUsage) {
    throw new Error("KUOTA_KUPON_HABIS");
  }

  let discount = 0;

  // 5. Hitung Potongan (FIXED atau PERCENT)
  if (coupon.discountType === "FIXED") {
    discount = coupon.discountValue;
  } else {
    discount = Math.floor((coupon.discountValue / 100) * amount);
  }

  // Jangan sampai diskon lebih besar dari harga tiket
  if (discount > amount) discount = amount;

  return {
    coupon,
    discount,
    finalAmount: amount - discount,
  };
}