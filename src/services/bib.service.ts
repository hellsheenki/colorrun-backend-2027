import { Prisma } from "@prisma/client";

/**
 * ATURAN PREFIX NOMOR BIB - COLOR RUN 2026 (KOMBINASI KATEGORI x GENDER)
 * ------------------------------------------------------------------
 *  Pelajar Cewek = 1  (Range 1001 - 1999)
 *  Pelajar Cowok = 2  (Range 2001 - 2999)
 *  Umum Cowok    = 3  (Range 3001 - 3999)
 *  Umum Cewek    = 4  (Range 4001 - 4999)
 *
 * Dipakai sebagai SINGLE SOURCE OF TRUTH di seluruh backend
 * (service ini + controller setBib) supaya konsisten dengan frontend.
 */
export function getBibPrefix(category: string, gender: string): string {
  const isPelajar = (category || "").toLowerCase().startsWith("pelajar");
  const g = (gender || "").toLowerCase();
  const isMale =
    g === "laki-laki" || g === "laki laki" || g === "male" || g === "l";

  if (isPelajar) {
    return isMale ? "2" : "1"; // Pelajar: Cowok=2, Cewek=1
  }
  return isMale ? "3" : "4"; // Umum: Cowok=3, Cewek=4
}

/**
 * GENERATE NEXT BIB - COLOR RUN EDITION
 * Prefix ditentukan oleh kombinasi Kategori (Pelajar/Umum) + Gender (lihat getBibPrefix).
 */
export async function generateNextBib(
  tx: Prisma.TransactionClient,
  category: string,
  gender: string
) {
  const prefix = getBibPrefix(category, gender);

  // Cari nomor terakhir yang sudah terdaftar untuk prefix tersebut (di RacePack)
  const lastParticipant = await tx.racePack.findFirst({
    where: {
      bibNumber: {
        gte: Number(prefix + "000"),
        lte: Number(prefix + "999")
      }
    },
    orderBy: { bibNumber: 'desc' },
    select: { bibNumber: true }
  });

  // Jika belum ada pendaftar di prefix tersebut, mulai dari 001. 
  // Jika sudah ada, tambahkan 1 dari nomor terakhir.
  const nextBibNumber = !lastParticipant || !lastParticipant.bibNumber 
    ? Number(prefix + "001") 
    : lastParticipant.bibNumber + 1;

  return nextBibNumber;
}