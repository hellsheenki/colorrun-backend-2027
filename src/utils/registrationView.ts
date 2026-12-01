import { Prisma } from "@prisma/client";

/**
 * Setelah Registration dipecah jadi Registration + Participant + RacePack,
 * helper ini menjaga KONTRAK API tetap "flat" seperti sebelumnya supaya
 * frontend, generator BIB, dan email tidak perlu ikut dirombak.
 *
 * - REG_INCLUDE  : include relasi participant + racePack pada query Registration.
 * - flattenRegistration(reg) : gabungkan field participant & racePack kembali
 *   ke level atas objek registration (bentuk lama), buang objek nested.
 */
export const REG_INCLUDE = {
  participant: true,
  racePack: true,
} satisfies Prisma.RegistrationInclude;

export function flattenRegistration(reg: any): any {
  if (!reg) return reg;
  const { participant, racePack, participantId, ...rest } = reg;
  return {
    ...rest,
    // --- field pindah ke Participant ---
    email: participant?.email ?? null,
    fullName: participant?.fullName ?? null,
    nik: participant?.nik ?? null,
    whatsapp: participant?.whatsapp ?? null,
    gender: participant?.gender ?? null,
    address: participant?.address ?? null,
    dateOfBirth: participant?.dateOfBirth ?? null,
    bloodType: participant?.bloodType ?? null,
    medicalInfo: participant?.medicalInfo ?? null,
    emergencyName: participant?.emergencyName ?? null,
    emergencyPhone: participant?.emergencyPhone ?? null,
    emergencyRelation: participant?.emergencyRelation ?? null,
    // --- field pindah ke RacePack ---
    bibNumber: racePack?.bibNumber ?? null,
    bibName: racePack?.bibName ?? null,
    isRacepackTaken: racePack?.isRacepackTaken ?? false,
    racepackTakenAt: racePack?.racepackTakenAt ?? null,
  };
}

export function flattenMany(regs: any[]): any[] {
  return (regs || []).map(flattenRegistration);
}
