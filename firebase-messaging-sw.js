importScripts('https://www.gstatic.com/firebasejs/9.0.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/9.0.0/firebase-messaging-compat.js');

// --- CONFIG FIREBASE ---
const firebaseConfig = {
  apiKey: "AIzaSyCcs_qS9dT1hUvRU_PH4FRRTVSMMvxDG50",
  authDomain: "road-to-top.firebaseapp.com",
  projectId: "road-to-top",
  storageBucket: "road-to-top.firebasestorage.app",
  messagingSenderId: "912121064832",
  appId: "1:912121064832:web:3c7b37ea3b196fb4ace565",
  measurementId: "G-DVBPVB7S3C"
};

firebase.initializeApp(firebaseConfig);
const messaging = firebase.messaging();

// Menangani notifikasi saat aplikasi dalam posisi background/tertutup
messaging.onBackgroundMessage((payload) => {
  console.log('[firebase-messaging-sw.js] Menerima pesan background ', payload);
  const notificationTitle = payload.notification?.title || payload.data?.title || 'Road to Top';
  const notificationOptions = {
    body: payload.notification?.body || payload.data?.body || 'Ada pembaruan belajar untukmu.',
    icon: './icon-192.png',
    data: { url: payload.data?.url || './index.html' }
  };
  self.registration.showNotification(notificationTitle, notificationOptions);
});

// Membuka link saat notifikasi diklik
self.addEventListener('notificationclick', function(event) {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || './index.html';
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          return client.navigate ? client.navigate(targetUrl) : Promise.resolve();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
