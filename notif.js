const { GoogleAuth } = require('google-auth-library');
const SB_URL = process.env.SB_URL;
const SB_KEY = process.env.SB_SERVICE_KEY;
const PROJECT_ID = "road-to-top"; 

if (!SB_URL || !SB_KEY) {
  console.error("❌ ERROR: SB_URL atau SB_SERVICE_KEY belum diisi!");
  process.exit(1); 
}

const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);

// Fungsi bantuan untuk request ke Supabase
async function sbFetch(endpoint, options = {}) {
  const headers = {
    'apikey': SB_KEY,
    'Authorization': `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    ...options.headers
  };
  return fetch(`${SB_URL}/rest/v1/${endpoint}`, { ...options, headers });
}

async function run() {
  console.log("Mulai mengecek murid...");

  // 1. Pengaturan Waktu WIB (UTC+7)
  const now = new Date();
  const wibTime = new Date(now.getTime() + (7 * 60 * 60 * 1000)); 
  const wibHour = wibTime.getUTCHours();
  const wibMinute = wibTime.getUTCMinutes();
  const todayDate = wibTime.toISOString().slice(0, 10); // Format YYYY-MM-DD

  // Hanya jalan antara jam 18:00 (6 sore) sampai 23:00 (11 malam)
  if (wibHour < 18 || wibHour >= 23) {
      console.log(`Sekarang jam ${wibHour}:${wibMinute} WIB. Di luar jam belajar. Robot berhenti.`);
      return; 
  }
  const currentHm = String(wibHour).padStart(2, '0') + ':' + String(wibMinute).padStart(2, '0');
  console.log(`Sekarang jam ${currentHm} WIB. Lanjut cek notif...`);

  try {
    // 2. Ambil Data (Users, Courses, Lessons, Progress)
    const users = await (await sbFetch(`users?role=eq.murid&is_active=eq.true&select=*`)).json();
    
    const courses = await (await sbFetch(`courses?is_published=eq.true&select=id,kelas`)).json();
    const publishedCourseIds = courses.map(c => c.id);
    if (publishedCourseIds.length === 0) return console.log("Tidak ada modul publish.");

    const lessons = await (await sbFetch(`daily_lessons?course_id=in.(${publishedCourseIds.join(',')})&select=id,course_id,judul_hari`)).json();
    const progress = await (await sbFetch(`student_progress?lulus=eq.true&select=user_id,lesson_id`)).json();
    const completedSet = new Set(progress.map(p => `${p.user_id}_${p.lesson_id}`));

    // 3. Siapkan Google Auth
    const auth = new GoogleAuth({
      credentials: serviceAccount,
      scopes: ['https://www.googleapis.com/auth/firebase.messaging']
    });
    const client = await auth.getClient();

    // 4. Looping tiap murid
    for (const u of users) {
      if (!u.fcm_token) continue;
      
      // Cek apakah hari ini sudah pernah dikirim notif
      if (u.last_fcm_notif_date === todayDate) continue; 

      // Cek apakah murid sedang aktif belajar (15 menit terakhir)
      if (u.last_active) {
        const diffMins = (now - new Date(u.last_active)) / 60000;
        if (diffMins < 15) {
          console.log(`[SKIP] ${u.nama} sedang aktif belajar.`);
          continue;
        }
      }

      // Cek apakah murid sudah selesai semua materi di kelasnya
      const userLessons = lessons.filter(l => courses.find(c => c.id === l.course_id)?.kelas === u.kelas);
      const unfinished = userLessons.filter(l => !completedSet.has(`${u.id}_${l.id}`));
      if (unfinished.length === 0) {
        // console.log(`[SKIP] ${u.nama} sudah selesai semua materi.`);
        continue; 
      }

      // Cek Jam Pengingat Murid
      const remindHm = (u.jam_pengingat || '19:00:00').slice(0, 5); // Cth: "19:00"
      
      // Jika waktu sekarang sudah melewati atau sama dengan jam pengingatnya
      if (currentHm >= remindHm) {
        console.log(`Mengirim notif ke ${u.nama} (Jadwal: ${remindHm})...`);
        
        try {
          const payload = {
            message: {
              token: u.fcm_token,
              notification: {
                title: "Waktunya Belajar! 📚",
                body: `Halo ${u.nama}, kamu belum menyelesaikan materi hari ini. Yuk buka Road to Top!`
              },
              webpush: {
                fcmOptions: { link: "https://keatdoesproject.github.io/roadtotop/" }
              }
            }
          };

          await client.request({
            url: `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`,
            method: 'POST',
            data: payload
          });

          console.log(`[SUKSES] Notif terkirim ke ${u.nama}`);
          
          // Tandai bahwa hari ini sudah dikirimi notif
          await sbFetch(`users?id=eq.${u.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ last_fcm_notif_date: todayDate })
          });
          
        } catch (error) {
          console.error(`[GAGAL] Notif ke ${u.nama}:`, error.response ? error.response.data : error.message);
        }
      }
    }
  } catch (err) {
    console.error("Terjadi kesalahan sistem:", err);
  }
}

run();
