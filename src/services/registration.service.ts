import prisma from "../utils/prisma";

export async function confirmRegistration(code: string) {
  const registration = await prisma.registration.findUnique({
    where: { registrationCode: code },
  });

  if (!registration) {
    throw new Error("REGISTRATION_NOT_FOUND");
  }

  if (registration.status !== "DRAFT") {
    throw new Error("INVALID_STATUS");
  }

  return prisma.registration.update({
    where: { registrationCode: code },
    data: {
      status: "CONFIRMED",
      confirmedAt: new Date(),
    },
  });
}

export async function agreeTerms(code: string) {
  const registration = await prisma.registration.findUnique({
    where: { registrationCode: code },
  });

  if (!registration) throw new Error("REGISTRATION_NOT_FOUND");

  // IZINKAN: DRAFT, CONFIRMED, atau bahkan yang udah AGREED_TERMS (biar gak error pas refresh)
  const allowAgree = ["DRAFT", "CONFIRMED", "AGREED_TERMS", "BIB_ASSIGNED"]; 
  if (!allowAgree.includes(registration.status)) {
    throw new Error("INVALID_STATUS");
  }

  return prisma.registration.update({
    where: { registrationCode: code },
    data: {
      status: "AGREED_TERMS",
      termsApprovedAt: new Date(),
    },
  });
}