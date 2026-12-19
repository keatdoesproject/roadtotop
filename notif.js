const { GoogleAuth } = require('google-auth-library');
const { createClient } = require('@supabase/supabase-js');
const WebSocket = require('ws');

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

let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);
} catch (err) {
  console.error("❌ ERROR: FCM_SERVICE_ACCOUNT bukan JSON yang valid:", err.message);
  process.exit(1);
}

const sb = createClient(SB_URL, SB_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false
  },
  realtime: {
    transport: WebSocket
  }
});

const HARI_INDO = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

async function fetchData(table, query, applyFilter = null) {
  let req = sb.from(table).select(query);
  if (typeof applyFilter === 'function') {
    req = applyFilter(req);
  }
  const { data, error } = await req;
  if (error) {
    // Jangan menganggap kegagalan query sebagai "tidak ada data";
    // hentikan run agar kesalahan tidak menghasilkan keputusan notif yang keliru.
    throw new Error(`Gagal mengambil data dari ${table}: ${error.message}`);
  }
  return data || [];
}

function getUnfinishedLessonsForUser(user, courses, lessons, completedSet, todayName, todayDateStr) {
  const activeCourseIds = new Set(
    courses.filter(c => {
      if ((c.kelas || '').toLowerCase() !== (user.kelas || '').toLowerCase()) return false;

      if (c.start_date) {
        const startStr = String(c.start_date).slice(0, 10);
        if (todayDateStr < startStr) return false;
      }
      return true;
    }).map(c => c.id)
  );

  let userLessons = lessons.filter(
    l => activeCourseIds.has(l.course_id) && !completedSet.has(`${user.id}_${l.id}`)
  );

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
  const todayDateStr =
    wibTime.getUTCFullYear() + '-' +
    String(wibTime.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(wibTime.getUTCDate()).padStart(2, '0');

  if (wibHour < 18 || wibHour >= 23) {
    console.log(`Sekarang jam ${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')} WIB. Di luar jam belajar. Robot berhenti.`);
    return;
  }

  const currentHm = `${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')}`;
  console.log(`Sekarang jam ${currentHm} WIB (${todayName}). Lanjut cek notif...`);

  try {
    const users = await fetchData(
      'users',
      'role,id,nama,kelas,mode_belajar,jadwal_mandiri,jadwal_libur,fcm_token,last_fcm_notif_time,last_active,jam_pengingat,notif_murid_aktif,is_active'
    );
    const activeUsers = users.filter(
      u => u.role === 'murid' && u.is_active === true && u.notif_murid_aktif !== false
    );

    const courses = await fetchData(
      'courses',
      'id,kelas,mapel,start_date,is_published',
      q => q.eq('is_published', true)
    );
    const lessons = await fetchData('daily_lessons', 'id,course_id,judul_hari');
    const progress = await fetchData('student_progress', 'user_id,lesson_id,lulus');

    const completedSet = new Set(
      progress.filter(p => p.lulus).map(p => `${p.user_id}_${p.lesson_id}`)
    );

    if (courses.length === 0) {
      console.log("Tidak ada modul publish. Robot berhenti.");
      return;
    }

    const auth = new GoogleAuth({
      credentials: serviceAccount,
      scopes: ['https://www.googleapis.com/auth/firebase.messaging']
    });
    const client = await auth.getClient();

    for (const u of activeUsers) {
      if (!u.fcm_token) continue;

      if (Array.isArray(u.jadwal_libur) && u.jadwal_libur.includes(todayName)) {
        console.log(`[SKIP] ${u.nama}: Hari ini (${todayName}) adalah hari libur.`);
        continue;
      }

      if (u.last_fcm_notif_time) {
        const diffMins = (now - new Date(u.last_fcm_notif_time)) / 60000;
        if (diffMins < 25) {
          console.log(`[SKIP] ${u.nama}: Baru saja dikirim notif ${Math.round(diffMins)} menit lalu.`);
          continue;
        }
      }

      if (u.last_active) {
        const diffMins = (now - new Date(u.last_active)) / 60000;
        if (diffMins < 15) {
          console.log(`[SKIP] ${u.nama}: Sedang aktif belajar (${Math.round(diffMins)} menit lalu).`);
          continue;
        }
      }

      const unfinished = getUnfinishedLessonsForUser(u, courses, lessons, completedSet, todayName, todayDateStr);
      if (unfinished.length === 0) {
        console.log(`[SKIP] ${u.nama}: Tidak ada materi tertunda untuk jadwal hari ini (atau modul belum dimulai).`);
        continue;
      }

      const remindHm = (u.jam_pengingat || '19:00:00').slice(0, 5);
      if (currentHm < remindHm) {
        console.log(`[SKIP] ${u.nama}: Belum masuk jam pengingat (${remindHm}).`);
        continue;
      }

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

        const { error: updErr } = await sb
          .from('users')
          .update({ last_fcm_notif_time: now.toISOString() })
          .eq('id', u.id);

        if (updErr) {
          console.error(`⚠️ [WARN] Gagal update last_fcm_notif_time untuk ${u.nama}:`, updErr.message);
        }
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
