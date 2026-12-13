const { GoogleAuth } = require('google-auth-library');
const { createClient } = require('@supabase/supabase-js');

const SB_URL = process.env.SB_URL;
const SB_KEY = process.env.SB_SERVICE_KEY;
const PROJECT_ID = "road-to-top"; // Project ID Firebase Anda

if (!SB_URL || !SB_KEY) {
  console.error("❌ ERROR: SB_URL atau SB_SERVICE_KEY belum diisi!");
  process.exit(1);
}

if (!process.env.FCM_SERVICE_ACCOUNT) {
  console.error("❌ ERROR: FCM_SERVICE_ACCOUNT belum diisi!");
  process.exit(1);
}

const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);
const sb = createClient(SB_URL, SB_KEY);
const HARI_INDO = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

// Fungsi Helper untuk mengambil data dengan aman
async function fetchData(table, query) {
  const { data, error } = await sb.from(table).select(query);
  if (error) {
    console.error(`Gagal mengambil data dari ${table}:`, error.message);
    return [];
  }
  return data || [];
}

// Fungsi untuk memfilter materi yang relevan untuk murid
function getUnfinishedLessonsForUser(user, courses, lessons, completedSet, todayName, todayDateObj) {
  // 1. Ambil mapel yang sesuai dengan kelas murid DAN sudah melewati start_date
  const activeCourseIds = new Set(
    courses.filter(c => {
      if ((c.kelas || '').toLowerCase() !== (user.kelas || '').toLowerCase()) return false;
      
      // Cek start_date
      if (c.start_date) {
        const start = new Date(c.start_date);
        start.setHours(0,0,0,0);
        if (todayDateObj < start) return false; // Belum mulai
      }
      return true;
    }).map(c => c.id)
  );

  // 2. Saring materi yang belum selesai
  let userLessons = lessons.filter(l => activeCourseIds.has(l.course_id) && !completedSet.has(`${user.id}_${l.id}`));

  // 3. Logika Mode A (Jadwal Mandiri)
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
  // Hitung Waktu WIB (UTC+7)
  const wibTime = new Date(now.getTime() + (7 * 60 * 60 * 1000));
  const wibHour = wibTime.getUTCHours();
  const wibMinute = wibTime.getUTCMinutes();
  const todayName = HARI_INDO[wibTime.getUTCDay()];
  
  // Format Tanggal WIB (YYYY-MM-DD) untuk pengecekan start_date dan last_active
  const todayDateStr = wibTime.getFullYear() + '-' + String(wibTime.getMonth() + 1).padStart(2, '0') + '-' + String(wibTime.getDate()).padStart(2, '0');
  const todayDateObj = new Date(todayDateStr);
  todayDateObj.setHours(0,0,0,0);

  // Berhenti di luar jam 18:00 - 23:00 WIB
  if (wibHour < 18 || wibHour >= 23) {
    console.log(`Sekarang jam ${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')} WIB. Di luar jam belajar. Robot berhenti.`);
    return;
  }

  const currentHm = `${String(wibHour).padStart(2, '0')}:${String(wibMinute).padStart(2, '0')}`;
  console.log(`Sekarang jam ${currentHm} WIB (${todayName}). Lanjut cek notif...`);

  try {
    // Ambil semua data yang dibutuhkan dari Supabase
    const users = await fetchData('users', 'role,id,nama,kelas,mode_belajar,jadwal_mandiri,jadwal_libur,fcm_token,last_fcm_notif_time,last_active,jam_pengingat,is_active');
    const activeUsers = users.filter(u => u.role === 'murid' && u.is_active === true);
    
    const courses = await fetchData('courses', 'id,kelas,mapel,start_date');
    const lessons = await fetchData('daily_lessons', 'id,course_id,judul_hari');
    const progress = await fetchData('student_progress', 'user_id,lesson_id,lulus');
    
    const completedSet = new Set(progress.filter(p => p.lulus).map(p => `${p.user_id}_${p.lesson_id}`));

    if (courses.length === 0) {
      console.log("Tidak ada modul publish. Robot berhenti.");
      return;
    }

    // Inisialisasi FCM Client
    const auth = new GoogleAuth({
      credentials: serviceAccount,
      scopes: ['https://www.googleapis.com/auth/firebase.messaging']
    });
    const client = await auth.getClient();

    for (const u of activeUsers) {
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

      // 4. Cek apakah sedang aktif belajar (15 menit terakhir)
      if (u.last_active) {
        const diffMins = (now - new Date(u.last_active)) / 60000;
        if (diffMins < 15) {
          console.log(`[SKIP] ${u.nama}: Sedang aktif belajar (${Math.round(diffMins)} menit lalu).`);
          continue;
        }
      }

      // 5. Cek apakah masih ada materi yang belum tuntas sesuai jadwal/mode dan start_date
      const unfinished = getUnfinishedLessonsForUser(u, courses, lessons, completedSet, todayName, todayDateObj);
      if (unfinished.length === 0) {
        console.log(`[SKIP] ${u.nama}: Tidak ada materi tertunda untuk jadwal hari ini (atau modul belum dimulai).`);
        continue;
      }

      // 6. Cek Jam Pengingat Murid
      const remindHm = (u.jam_pengingat || '19:00:00').slice(0, 5);
      if (currentHm < remindHm) {
        console.log(`[SKIP] ${u.nama}: Belum masuk jam pengingat (${remindHm}).`);
        continue;
      }

      // --- JIKA SEMUA SYARAT TERPENUHI, KIRIM NOTIF ---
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

        // Catat waktu kirim notif agar tidak spam
        await sb.from('users').update({ last_fcm_notif_time: now.toISOString() }).eq('id', u.id);
        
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
