const { GoogleAuth } = require('google-auth-library');

const SB_URL = process.env.SB_URL;
const SB_KEY = process.env.SB_SERVICE_KEY;
const PROJECT_ID = "road-to-top";

if (!SB_URL || !SB_KEY) {
  console.error("❌ ERROR: SB_URL atau SB_SERVICE_KEY belum diisi!");
  process.exit(1);
}

if (!process.env.FCM_SERVICE_ACCOUNT) {
  console.error("❌ ERROR: FCM_SERVICE_ACCOUNT belum diisi!");
  process.exit(1);
}

const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);
const HARI_INDO = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

async function sbFetch(endpoint, options = {}) {
  const headers = {
    'apikey': SB_KEY,
    'Authorization': `Bearer ${SB_KEY}`,
    'Content-Type': 'application/json',
    ...options.headers
  };
  const res = await fetch(`${SB_URL}/rest/v1/${endpoint}`, { ...options, headers });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Supabase error (${res.status}): ${errText}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function getUnfinishedLessonsForUser(user, courses, lessons, completedSet, todayName) {
  const classCourseIds = new Set(
    courses.filter(c => (c.kelas || '').toLowerCase() === (user.kelas || '').toLowerCase()).map(c => c.id)
  );

  let userLessons = lessons.filter(l => classCourseIds.has(l.course_id) && !completedSet.has(`${user.id}_${l.id}`));

  if (user.mode_belajar === 'A' && user.jadwal_mandiri && typeof user.jadwal_mandiri === 'object') {
    const rawJadwal = user.jadwal_mandiri[todayName];
    if (typeof rawJadwal === 'string' && rawJadwal.trim() !== '') {
      const allowedMapel = rawJadwal.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      if (allowedMapel.length > 0) {
        const courseMap = new Map(courses.map(c => [c.id, (c.mapel || '').toLowerCase()]));
        userLessons = userLessons.filter(l => allowedMapel.includes(courseMap.get(l.course_id) || ''));
      }
    }
  }

  return userLessons;
}

async function run() {
  console.log("Mulai mengecek murid...");

  const now = new Date();
  const wibTime = new Date(now.getTime() + (7 * 60 * 60 * 1000));
  const wibHour = wibTime.getUTCHours();
  const wibMinute = wibTime.getUTCMinutes();
  const todayName = HARI_INDO[wibTime.getUTCDay()];

  // Berhenti di luar jam 18:00 - 23:00 WIB
  if (wibHour < 18 || wibHour >= 23) {
    console.log(`Sekarang jam ${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')} WIB. Di luar jam belajar. Robot berhenti.`);
    return;
  }

  const currentHm = `${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')}`;
  console.log(`Sekarang jam ${currentHm} WIB (${todayName}). Lanjut cek notif...`);

  try {
    const users = await sbFetch(`users?role=eq.murid&is_active=eq.true&select=*`) || [];
    const courses = await sbFetch(`courses?is_published=eq.true&select=id,kelas,mapel`) || [];
    const publishedCourseIds = courses.map(c => c.id);

    if (publishedCourseIds.length === 0) {
      console.log("Tidak ada modul publish. Robot berhenti.");
      return;
    }

    const lessons = await sbFetch(`daily_lessons?course_id=in.(${publishedCourseIds.join(',')})&select=id,course_id,judul_hari`) || [];
    const progress = await sbFetch(`student_progress?lulus=eq.true&select=user_id,lesson_id`) || [];
    const completedSet = new Set(progress.map(p => `${p.user_id}_${p.lesson_id}`));

    const auth = new GoogleAuth({
      credentials: serviceAccount,
      scopes: ['https://www.googleapis.com/auth/firebase.messaging']
    });
    const client = await auth.getClient();

    for (const u of users) {
      // 1. Cek Token
      if (!u.fcm_token) continue;

      // 2. Cek Hari Libur Murid
      if (Array.isArray(u.jadwal_libur) && u.jadwal_libur.includes(todayName)) {
        console.log(`[SKIP] ${u.nama}: Hari ini (${todayName}) adalah hari libur.`);
        continue;
      }

      // 3. Cek Anti-Spam Jeda 25 Menit
      if (u.last_fcm_notif_time) {
        const diffMins = (now - new Date(u.last_fcm_notif_time)) / 60000;
        if (diffMins < 25) {
          console.log(`[SKIP] ${u.nama}: Baru saja dikirim notif ${Math.round(diffMins)} menit lalu.`);
          continue;
        }
      }

      // 4. Cek apakah sedang aktif belajar
      if (u.last_active) {
        const diffMins = (now - new Date(u.last_active)) / 60000;
        if (diffMins < 15) {
          console.log(`[SKIP] ${u.nama}: Sedang aktif belajar (${Math.round(diffMins)} menit lalu).`);
          continue;
        }
      }

      // 5. Cek apakah masih ada materi yang belum tuntas sesuai jadwal/mode
      const unfinished = getUnfinishedLessonsForUser(u, courses, lessons, completedSet, todayName);
      if (unfinished.length === 0) {
        console.log(`[SKIP] ${u.nama}: Tidak ada materi tertunda untuk jadwal hari ini.`);
        continue;
      }

      // 6. Cek Jam Pengingat Murid
      const remindHm = (u.jam_pengingat || '19:00:00').slice(0, 5);
      if (currentHm < remindHm) {
        console.log(`[SKIP] ${u.nama}: Belum masuk jam pengingat (${remindHm}).`);
        continue;
      }

      // --- KIRIM NOTIF ---
      console.log(`Mengirim notif ke ${u.nama} (Jadwal: ${remindHm})...`);

      try {
        const payload = {
          message: {
            token: u.fcm_token,
            notification: {
              title: "Waktunya Belajar! 📚",
              body: `Halo ${u.nama}, kamu belum menyelesaikan materi hari ini. Yuk buka Road to Top!`
            },
            data: {
              url: "https://keatdoesproject.github.io/roadtotop/"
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

        console.log(`✅ [SUKSES] Notif terkirim ke ${u.nama}`);

        await sbFetch(`users?id=eq.${u.id}`, {
          method: 'PATCH',
          body: JSON.stringify({ last_fcm_notif_time: now.toISOString() })
        });
      } catch (error) {
        console.error(`❌ [GAGAL] Notif ke ${u.nama}:`, error.response ? error.response.data : error.message);
      }
    }
  } catch (err) {
    console.error("Terjadi kesalahan sistem:", err);
    process.exitCode = 1;
  }
}

run();
