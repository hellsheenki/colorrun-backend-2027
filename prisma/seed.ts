import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function main() {
  console.log('>> Memulai proses seeding untuk Color Run...');

  // Reset/Create SystemConfig ID 1
  const config = await prisma.systemConfig.upsert({
    where: { id: 1 },
    update: {},
    create: {
      id: 1,
      maintenanceMode: false,
      maintenanceMsg: "Pendaftaran Color Run sementara ditutup...",
      rules: "1. Peserta wajib sehat jasmani\n2. Mengikuti rute yang ditentukan\n3. Memakai kaos resmi Color Run",

      // HARGA (placeholder - owner atur final di Dashboard Admin)
      priceEarlyBird: 145000,
      pricePresale: 170000,
      priceNormal: 195000,
      serviceFee: 5000,

      // KUOTA (0 = unlimited)
      quotaEarlyBird: 0,
      quotaPresale: 0,
      quotaNormal: 0,

      // JADWAL (placeholder - sesuaikan di Dashboard Admin)
      earlyBirdStart: new Date('2027-02-01T00:00:00Z'),
      earlyBirdEnd: new Date('2027-02-14T23:59:59Z'),
      presaleStart: new Date('2027-02-15T00:00:00Z'),
      presaleEnd: new Date('2027-03-15T23:59:59Z'),
      normalStart: new Date('2027-03-16T00:00:00Z'),
      normalEnd: new Date('2027-04-18T23:59:59Z'),

      locationName: "Alun Alun Taman Merdeka Pangkalpinang",
      racepackDate: "TBA",
      operationalHours: "16.00 - 22.00",
      routeMapUrl: "[]"
    },
  });

  console.log('>> Konfigurasi Sistem Color Run berhasil dibuat:', config);
}

main()
  .catch((e) => {
    console.error('XX Seeding Gagal:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
