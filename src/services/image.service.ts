import { createCanvas, loadImage, registerFont } from 'canvas';
import path from 'path';

// Register font di backend (Pastiin file font ada di folder assets backend)
registerFont(path.join(__dirname, '../../assets/BabySchoolItalic.ttf'), { family: 'OwnerFont' });

export const generateBibBuffer = async (data: any) => {
  const templateId = data.category === "Pelajar" ? "isi_pink_uo86r7" : "biru_xhwvpj";
  const imageUrl = `https://res.cloudinary.com/dxstcxmec/image/upload/w_2000,f_png,pg_1/${templateId}.png`;
  
  const img = await loadImage(imageUrl);
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');

  // 1. Draw Template
  ctx.drawImage(img, 0, 0);

  // 2. Logic Perfect BIB Lu
  ctx.fillStyle = "#FFFFFF";
  ctx.textAlign = "center";

  const bibText = data.bibNumber.toString();
  const bibFontSize = 380;
  const bibSpacing = 40;

  ctx.font = `italic 900 ${bibFontSize}px 'OwnerFont'`;

  let totalBibWidth = 0;
  for (let i = 0; i < bibText.length; i++) {
    totalBibWidth += ctx.measureText(bibText[i]).width;
    if (i < bibText.length - 1) totalBibWidth += bibSpacing;
  }

  let startX = (canvas.width - totalBibWidth) / 2;
  let bibY = canvas.height / 2 + 20;

  for (let i = 0; i < bibText.length; i++) {
    const char = bibText[i];
    const charWidth = ctx.measureText(char).width;
    ctx.fillText(char, startX + charWidth / 2, bibY);
    startX += charWidth + bibSpacing;
  }

  // 3. Logic Nama Perfect
  ctx.font = "italic 600 180px 'OwnerFont'";
  ctx.fillText((data.bibName || data.fullName).toUpperCase(), canvas.width / 2, canvas.height / 2 + 250);

  return canvas.toBuffer('image/png');
};