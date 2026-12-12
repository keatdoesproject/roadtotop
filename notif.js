const { OAuth2Client } = require('google-auth-library');
const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);
const SB_URL = process.env.SB_URL;
const SB_KEY = process.env.SB_SERVICE_KEY;
const PROJECT_ID = "road-to-top"; // Project ID Firebase Anda

async function run() {
  console.log("Mulai mengecek murid...");

  // 1. Inisialisasi Google Auth
  const oAuth2Client = new OAuth2Client({
    clientEmail: serviceAccount.client_email,
    privateKey: serviceAccount.private_key,
    scopes: ['https://www.googleapis.com/auth/firebase.messaging'],
  });

  // 2. Ambil data murid dari Supabase
  const res = await fetch(`${SB_URL}/rest/v1/users?role=eq.murid&is_active=eq.true&select=*`, {
    headers: { 'apikey': SB_KEY, 'Authorization': `Bearer ${SB_KEY}` }
  });
  const users = await res.json();
  
  const now = new Date();

  for (const u of users) {
    if (!u.fcm_token) continue;

    // Anti-Spam: Jika murid aktif 15 menit terakhir, lewati
    if (u.last_active) {
      const lastActive = new Date(u.last_active);
      const diffMins = (now - lastActive) / 60000;
      if (diffMins < 15) {
        console.log(`[SKIP] ${u.nama} sedang aktif belajar.`);
        continue;
      }
    }

    // 3. Kirim Notifikasi via FCM V1 API
    try {
      const payload = {
        message: {
          token: u.fcm_token,
          notification: {
            title: "Waktunya Belajar! 📚",
            body: `Halo ${u.nama}, kamu belum menyelesaikan materi hari ini. Yuk buka Road to Top!`
          },
          webpush: {
            fcmOptions: {
              link: "https://keatdoesproject.github.io/roadtotop/" // GANTI DENGAN LINK GITHUB PAGES ANDA
            }
          }
        }
      };

      const fcmRes = await oAuth2Client.request({
        url: `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
        method: 'POST',
        data: payload
      });

      console.log(`[SUKSES] Notif terkirim ke ${u.nama}`);
    } catch (error) {
      console.error(`[GAGAL] Notif ke ${u.nama}:`, error.message);
    }
  }
}

run();
