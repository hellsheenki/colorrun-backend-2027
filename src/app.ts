import express, { Request, Response, NextFunction } from "express";
import cors from "cors";
import dotenv from "dotenv";
import adminRoutes from "./routes/admin.route";
import registrationRoutes from "./routes/registrations.route";
import webhookRoutes from "./routes/webhook.route";
import paymentRoutes from "./routes/payment.route";
import { rateLimit } from "./middlewares/rateLimit";

dotenv.config();

const app = express();

// Percaya header proxy (Render/Nginx) supaya IP asli kebaca rate limiter
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Header keamanan dasar (tanpa dependency tambahan). Ini API JSON murni,
// jadi aman untuk melarang di-embed/iframe & sniffing tipe konten.
app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Strict-Transport-Security", "max-age=15552000; includeSubDomains");
    next();
});

// Allowed origins untuk Djoeang Color Run 2027.
// Bisa dioverride lewat ENV ALLOWED_ORIGINS (comma-separated).
const allowedOrigins = (process.env.ALLOWED_ORIGINS ||
    "https://colorrun.djoeangfunrun.id,http://localhost:3000")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

app.use(cors({
    origin: (origin, callback) => {
        // Izinkan request tanpa origin (mis. curl, mobile app, server-to-server)
        if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
        // false (bukan Error) -> browser yang blok, server gak lempar 500.
        return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-admin-password', 'cache-control'],
    maxAge: 86400, // cache preflight 24 jam -> OPTIONS gak dikirim tiap request
}));

// Batasi ukuran body biar gak gampang dibanjiri payload gede
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// --- RATE LIMITING ---
// Limiter global: jaring pengaman anti-banjir per IP.
// Endpoint tulis yang rawan spam (create registrasi, set BIB, proses bayar)
// dikasih limiter lebih ketat langsung di file route-nya masing-masing.
// Webhook Midtrans sengaja TIDAK dilimit ketat supaya callback bayar
// dari server Midtrans gak keblokir.
// 300/menit: cukup longgar untuk banyak user di balik 1 IP (wifi sekolah,
// CGNAT operator seluler) tapi tetap nahan bot yang nyepam.
app.use(rateLimit({ windowMs: 60_000, max: 300 }));

app.get("/health", (_, res) => res.json({ ok: true, status: "GACOR" }));

app.use("/api/v1/registrations", registrationRoutes);
app.use("/api/v1/admin", adminRoutes);
app.use("/api/v1/webhook", webhookRoutes);
app.use("/api/v1/payments", paymentRoutes);

// 404 JSON untuk route yang tidak ada (jangan bocorin struktur server).
app.use((_req: Request, res: Response) => {
    res.status(404).json({ message: "NOT_FOUND" });
});

// Error handler global: body JSON rusak, payload kegedean, atau error tak
// terduga. Detail cuma ditulis ke log server, user cukup dapat pesan umum.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === "entity.parse.failed") {
        return res.status(400).json({ message: "Format data tidak valid" });
    }
    if (err?.type === "entity.too.large") {
        return res.status(413).json({ message: "Data terlalu besar" });
    }
    console.error("UNHANDLED_ERROR:", err?.message || err);
    res.status(500).json({ message: "Server lagi sibuk, coba lagi sebentar ya." });
});

export default app;