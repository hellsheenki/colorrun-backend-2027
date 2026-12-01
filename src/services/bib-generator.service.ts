import { createCanvas, loadImage, GlobalFonts } from "@napi-rs/canvas";
import path from "path";
import prisma from "../utils/prisma";

// Template BIB resmi Color Run 2027 (desain dgn contoh "2805 / RUNNER NAME /
// Emergency Contact : 0812 3456 7890" yang ditimpa data asli peserta).
const TEMPLATE_PATH = path.resolve(process.cwd(), "assets/blankbib.png");

// ============================================================
//  FONT DESAIN (mirip template). @napi-rs/canvas -> registerFromPath JALAN
//  di Windows & Linux (beda dgn node-canvas lama yg fallback ke Sans).
//  - Angka: Paytone One (rounded heavy, mirip font nomor template)
//  - Nama : Poppins Bold
//  - Emergency: Poppins Regular (label) + Poppins Bold (nomor)
// ============================================================
const FONT_DIR = path.resolve(process.cwd(), "assets/fonts");
let fontsReady = false;
function ensureFonts() {
  if (fontsReady) return;
  try {
    GlobalFonts.registerFromPath(path.join(FONT_DIR, "PaytoneOne-Regular.ttf"), "BibNum");
    GlobalFonts.registerFromPath(path.join(FONT_DIR, "Poppins-Bold.ttf"), "BibBold");
    GlobalFonts.registerFromPath(path.join(FONT_DIR, "Poppins-Regular.ttf"), "BibReg");
  } catch (e) {
    // Kalau gagal, render tetap jalan pakai fallback sans (jangan sampai crash).
    console.warn("[bib] registerFromPath gagal:", (e as Error).message);
  }
  fontsReady = true;
}

// ============================================================
//  KONFIG POSISI OVERLAY (fraksi 0..1 dari lebar/tinggi template).
//  Diselaraskan ke placeholder template. Tiap bagian ditutup kotak PUTIH
//  dulu lalu ditimpa data asli — rapi persis template. HARUS sinkron dgn
//  preview-bib.js.
// ============================================================
const NUM = {
  POS_X: 0.5, POS_Y: 0.469, SCALE: 0.26, FILL: "#8E2DE2", MAXW: 0.70,
  COVER: { x0: 0.142, x1: 0.858, y0: 0.366, y1: 0.576 },
};
const NAME = {
  POS_Y: 0.62, SCALE: 0.072, FILL: "#EC1C8E", MAXW: 0.66,
  COVER: { x0: 0.205, x1: 0.795, y0: 0.593, y1: 0.650 },
};
const EMERG = {
  POS_X: 0.5, POS_Y: 0.667, SCALE: 0.030, LABEL_FILL: "#1F2937", PHONE_FILL: "#111111", MAXW: 0.52,
  COVER: { x0: 0.205, x1: 0.795, y0: 0.651, y1: 0.686 },
};

// Template cukup dibaca dari disk SEKALI, bukan tiap request.
let templatePromise: ReturnType<typeof loadImage> | null = null;
function getTemplate() {
  if (!templatePromise) {
    templatePromise = loadImage(TEMPLATE_PATH).catch((e) => {
      templatePromise = null; // biar bisa dicoba lagi kalau gagal
      throw e;
    });
  }
  return templatePromise;
}

// Cache hasil render (LRU kecil). Halaman success + email + tombol unduh
// minta BIB yang sama berkali-kali; render canvas itu mahal CPU.
const RENDER_CACHE_MAX = 40;
const renderCache = new Map<string, Buffer>();

export async function generateBibImage(registrationCode: string): Promise<Buffer> {
  ensureFonts();

  const reg = await prisma.registration.findUnique({
    where: { registrationCode },
    select: {
      racePack: { select: { bibNumber: true, bibName: true } },
      participant: { select: { fullName: true, emergencyPhone: true } },
    },
  });

  const data = {
    bibNumber: reg?.racePack?.bibNumber ?? null,
    bibName: reg?.racePack?.bibName ?? null,
    fullName: reg?.participant?.fullName ?? "",
    emergencyPhone: reg?.participant?.emergencyPhone ?? "",
  };

  if (!data.bibNumber) {
    throw new Error("DATA_INCOMPLETE_OR_NOT_FOUND");
  }

  const bibText = data.bibNumber.toString();
  const bibName = (data.bibName || data.fullName || "").trim().toUpperCase();
  const emergency = (data.emergencyPhone || "").trim();

  const cacheKey = `${bibText}|${bibName}|${emergency}`;
  const cachedBuf = renderCache.get(cacheKey);
  if (cachedBuf) {
    renderCache.delete(cacheKey); // refresh posisi LRU
    renderCache.set(cacheKey, cachedBuf);
    return cachedBuf;
  }

  // 1. Load template & siapkan canvas seukuran template
  const img = await getTemplate();
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext("2d") as any;
  ctx.drawImage(img, 0, 0);
  const W = canvas.width, H = canvas.height;
  ctx.textBaseline = "middle";

  const cover = (c: { x0: number; x1: number; y0: number; y1: number }) => {
    ctx.save();
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(W * c.x0, H * c.y0, W * (c.x1 - c.x0), H * (c.y1 - c.y0));
    ctx.restore();
  };

  // 2. NOMOR BIB — tutup contoh "2805", tulis nomor asli (ungu, PaytoneOne, auto-fit).
  cover(NUM.COVER);
  ctx.textAlign = "center";
  let numSize = Math.round(H * NUM.SCALE);
  ctx.font = `${numSize}px BibNum`;
  while (ctx.measureText(bibText).width > W * NUM.MAXW && numSize > 60) {
    numSize -= 6;
    ctx.font = `${numSize}px BibNum`;
  }
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,0.12)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 5;
  ctx.fillStyle = NUM.FILL;
  ctx.fillText(bibText, W * NUM.POS_X, H * NUM.POS_Y);
  ctx.restore();

  // 3. NAMA — tutup "RUNNER NAME", tulis nama asli (pink, Poppins Bold, auto-fit).
  if (bibName) {
    cover(NAME.COVER);
    ctx.textAlign = "center";
    let nmSize = Math.round(H * NAME.SCALE);
    ctx.font = `${nmSize}px BibBold`;
    while (ctx.measureText(bibName).width > W * NAME.MAXW && nmSize > 24) {
      nmSize -= 2;
      ctx.font = `${nmSize}px BibBold`;
    }
    ctx.fillStyle = NAME.FILL;
    ctx.fillText(bibName, W * 0.5, H * NAME.POS_Y);
  }

  // 4. KONTAK DARURAT — "Emergency Contact : " (regular) + nomor (bold),
  //    di-center sebagai satu grup. Persis layout template.
  {
    cover(EMERG.COVER);
    const label = "Emergency Contact : ";
    const phone = emergency || "-";
    let emSize = Math.round(H * EMERG.SCALE);
    const fit = () => {
      ctx.font = `${emSize}px BibReg`;
      const wl = ctx.measureText(label).width;
      ctx.font = `${emSize}px BibBold`;
      const wp = ctx.measureText(phone).width;
      return { wl, wp, total: wl + wp };
    };
    let m = fit();
    while (m.total > W * EMERG.MAXW && emSize > 12) {
      emSize -= 1;
      m = fit();
    }
    const startX = W * 0.5 - m.total / 2;
    ctx.textAlign = "left";
    ctx.font = `${emSize}px BibReg`;
    ctx.fillStyle = EMERG.LABEL_FILL;
    ctx.fillText(label, startX, H * EMERG.POS_Y);
    ctx.font = `${emSize}px BibBold`;
    ctx.fillStyle = EMERG.PHONE_FILL;
    ctx.fillText(phone, startX + m.wl, H * EMERG.POS_Y);
  }

  const buffer = canvas.toBuffer("image/png");
  renderCache.set(cacheKey, buffer);
  if (renderCache.size > RENDER_CACHE_MAX) {
    renderCache.delete(renderCache.keys().next().value as string);
  }
  return buffer;
}
