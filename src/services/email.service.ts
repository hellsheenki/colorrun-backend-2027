import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY);

export const sendRegistrationEmail = async (
  to: string,
  fullName: string,
  bibNumber: string,
  bibBuffer: Buffer,
  registrationCode: string
) => {
  try {
    const { data, error } = await resend.emails.send({
      from: 'Djoeang Color Run <admin@djoeangfunrun.id>',
      to: [to],
      subject: `KONFIRMASI PENDAFTARAN - BIB #${bibNumber} - ${fullName.toUpperCase()}`,
      attachments: [
        {
          filename: `BIB_RESMI_${bibNumber}.png`,
          content: bibBuffer,
        },
      ],
      html: `
        <div style="font-family: 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; padding: 20px;">
          <div style="max-width: 600px; margin: 0 auto; background-color: #ffffff; border-radius: 40px; overflow: hidden; border: 1px solid #e2e8f0; box-shadow: 0 20px 50px rgba(0,0,0,0.05);">
            
            <!-- HEADER TEMA COLOR RUN -->
            <div style="background-color: #0e7490; padding: 60px 20px; text-align: center;">
              <h1 style="color: #ffffff; margin: 0; font-size: 32px; font-weight: 900; font-style: italic; text-transform: uppercase; letter-spacing: -1px;">DJOEANG COLOR RUN 2027</h1>
              <p style="color: #ffffff; margin: 5px 0 0 0; font-size: 12px; font-weight: 800; letter-spacing: 2px; opacity: 0.9;">RUN WITH HEART, KEEP DJOEANG</p>
            </div>

            <div style="padding: 40px; text-align: center;">
              <h2 style="font-size: 24px; color: #0f172a; margin-bottom: 10px; font-weight: 800; text-transform: uppercase;">PEMBAYARAN BERHASIL! 🏅</h2>
              
              <p style="font-size: 16px; color: #475569; line-height: 1.6;">
                Halo <b>${fullName.toUpperCase()}</b>,<br><br>
                Selamat! Kamu telah resmi terdaftar sebagai peserta <b>Djoeang Color Run 2027</b>. Persiapkan staminamu untuk menikmati rute lari yang seru dan penuh energi!
              </p>

              <!-- STATUS BADGE -->
              <div style="background-color: #ecfaff; border-radius: 25px; padding: 25px; margin: 30px 0; border: 2px dashed #0e7490;">
                <p style="font-size: 12px; color: #0e7490; font-weight: 700; margin: 0; text-transform: uppercase; letter-spacing: 1px;">Status Pendaftaran:</p>
                <p style="font-size: 22px; color: #0f172a; font-weight: 900; margin: 5px 0;">LUNAS / TERVERIFIKASI</p>
              </div>

              <p style="font-size: 15px; color: #475569; margin-bottom: 20px;">
                Kami lampirkan <b>BIB Resmi</b> kamu pada email ini. Silakan unduh dan simpan gambar tersebut untuk digunakan saat pengambilan <i>racepack</i> nanti.
              </p>

              <!-- REMINDER BOX -->
              <div style="text-align: left; background-color: #f8fafc; padding: 20px; border-radius: 20px; border-left: 5px solid #65a30d;">
                <p style="margin: 0; font-size: 13px; color: #0f172a; font-weight: 800;">INFO PENTING:</p>
                <ul style="margin: 10px 0 0 0; padding-left: 20px; font-size: 13px; color: #64748b; line-height: 1.5;">
                  <li>Bawa identitas diri asli saat pengambilan racepack.</li>
                  <li>Tunjukkan email ini atau gambar BIB terlampir kepada panitia.</li>
                  <li>Sampai jumpa di garis start!</li>
                </ul>
              </div>
            </div>

            <!-- FOOTER -->
            <div style="padding: 30px; text-align: center; background-color: #ffffff; border-top: 1px solid #f1f5f9;">
              <p style="font-size: 11px; color: #94a3b8; font-weight: 700; text-transform: uppercase; letter-spacing: 1.5px; margin: 0;">
                OFFICIAL RUNNER OF DJOEANG COLOR RUN © 2027
              </p>
            </div>
          </div>
          
          <div style="text-align: center; margin-top: 20px;">
             <p style="font-size: 12px; color: #64748b;">
                Email ini dikirim secara otomatis, mohon tidak membalas email ini.
             </p>
          </div>
        </div>
      `,
    });

    if (error) throw new Error(error.message);
    console.log(`✅ Email Color Run berhasil dikirim ke: ${to}`);
  } catch (error: any) {
    console.error("❌ Gagal mengirim email via Resend:", error.message);
    throw error;
  }
};