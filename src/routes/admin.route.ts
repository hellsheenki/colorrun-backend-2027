import { Router } from "express";
import prisma from "../utils/prisma";
import { adminAuth, adminLogin, adminSession } from "../middlewares/admin.middleware";
import { rateLimit } from "../middlewares/rateLimit";
import { invalidateConfigCache } from "../utils/configCache";
import { 
  syncPaidParticipantsLogic,
  getDashboardStats, 
  adminUpdateParticipant, 
  getRecoveryLink,
  renewPaymentLink,
  exportToExcel,
  searchRegistration,
  markParticipantPaid, reconcilePayments,
  searchRacepackParticipants, getRacepackStats, getRecentPickups, toggleRacepackStatus,
  createCoupon, getAllCoupons, getCouponDetail, deleteCoupon, toggleCouponStatus, updateCoupon
} from "../controllers/admin.controller";
import { deleteRegistration } from "../controllers/registrations.controller";
import { bulkDeleteRegistrations } from "../controllers/registrations.controller";

const router = Router();

// Login & cek sesi WAJIB di atas adminAuth (belum punya token).
// Limiter ketat biar password admin gak bisa di-brute force.
const loginLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 10,
  message: "Terlalu banyak percobaan login. Coba lagi 15 menit lagi.",
});
router.post("/login", loginLimiter, adminLogin);
router.get("/session", adminSession);

// Proteksi Admin
router.use(adminAuth);

router.post("/coupons", createCoupon);
router.get("/coupons", getAllCoupons);
router.get("/coupons/:code/detail", getCouponDetail);
router.delete("/coupons/:id", deleteCoupon);
router.patch("/coupons/:id/toggle", toggleCouponStatus);
router.patch("/coupons/:id", updateCoupon);

// Dashboard & Export
router.get("/dashboard", getDashboardStats);
router.get("/export-excel", exportToExcel); // BALIK KE GET

// Peserta & Payment
router.patch("/participant/:code", adminUpdateParticipant);
router.get("/recovery-link/:code", getRecoveryLink);
router.post("/renew-link/:code", renewPaymentLink);
router.post("/participant/:code/mark-paid", markParticipantPaid); // Recovery: tandai PAID manual
router.post("/reconcile-payments", reconcilePayments);            // Sisir & settle pembayaran telat

// --- SEARCH REGISTRATION (CEK BIB) ---
router.get("/registrations/search", searchRegistration); // <-- GUE TAMBAHIN INI

// Deletions
router.delete("/participant/:code", deleteRegistration);
router.delete("/participants/bulk", bulkDeleteRegistrations);

// 1. Ambil Pengaturan (GET)
router.get("/config", async (req, res) => {
  try {
    const config = await prisma.systemConfig.findUnique({ where: { id: 1 } });
    res.json(config);
  } catch (err: any) {
    res.status(500).json({ message: err.message });
  }
});

// 2. Update Pengaturan (PATCH/PUT)
// Sengaja partial update (Maintenance.tsx cuma kirim maintenanceMsg).
router.patch("/config", async (req, res) => {
  try {
    const { id, updatedAt, ...data } = req.body || {};

    const updatedConfig = await prisma.systemConfig.update({
      where: { id: 1 },
      data: {
        ...data,
        // Pastiin tanggal di-convert ke format Date JS
        presaleStart: data.presaleStart ? new Date(data.presaleStart) : undefined,
        presaleEnd: data.presaleEnd ? new Date(data.presaleEnd) : undefined,
        normalStart: data.normalStart ? new Date(data.normalStart) : undefined,
        normalEnd: data.normalEnd ? new Date(data.normalEnd) : undefined,
      }
    });

    invalidateConfigCache(); // reset cache biar setting baru langsung aktif
    res.json({ message: "Pengaturan Berhasil Disimpan!", updatedConfig });
  } catch (err: any) {
    console.error("UPDATE_CONFIG_ERROR:", err.message);
    res.status(500).json({ message: "Gagal menyimpan pengaturan" });
  }
});

router.post("/sync-paid-data", syncPaidParticipantsLogic);

router.get("/racepack/search", searchRacepackParticipants); // Route buat search bar
router.get("/racepack/stats", getRacepackStats);           // Route buat widget angka sisa baju
router.patch("/racepack/update/:code", toggleRacepackStatus); // Route buat tombol centang
router.get("/racepack/recent", getRecentPickups);

export default router;