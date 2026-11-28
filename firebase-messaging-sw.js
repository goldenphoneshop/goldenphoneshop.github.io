/* global firebase, clients */
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");

const PWA_CACHE = "golden-eagle-pwa-v1";
const APP_SHELL = [
  "./",
  "./index.html",
  "./football.html",
  "./manifest.webmanifest",
  "./Image/icon-192.png",
  "./Image/icon-512.png",
  "./Image/icon-maskable-512.png",
  "./Image/app-logo.jpg"
];

firebase.initializeApp({
  apiKey: "AIzaSyAuEIGypz6qdsHfTYuSg4nS-CloXcqDGGc",
  authDomain: "golden-eagle-marketplace.firebaseapp.com",
  projectId: "golden-eagle-marketplace",
  storageBucket: "golden-eagle-marketplace.firebasestorage.app",
  messagingSenderId: "120512676475",
  appId: "1:120512676475:web:9f451f54ff3d36771258de"
});

firebase.messaging().onBackgroundMessage(payload => {
  const title = payload.notification?.title || "Golden Eagle Football";
  self.registration.showNotification(title, {
    body: payload.notification?.body || "Open the Football Hub for a match update.",
    icon: "./Image/app-logo.jpg",
    badge: "./Image/app-logo.jpg",
    data: { url: payload.data?.url || "./football.html" }
  });
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = event.notification.data?.url || "./football.html";
  event.waitUntil(clients.openWindow(new URL(url, self.location.href).href));
});

self.addEventListener("install", event => {
  event.waitUntil(caches.open(PWA_CACHE)
    .then(cache => cache.addAll(APP_SHELL))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith("golden-eagle-pwa-") && key !== PWA_CACHE)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin ||
      !["document", "script", "style", "font", "image", "manifest"].includes(request.destination)) {
    return;
  }
  if (request.mode === "navigate") {
    event.respondWith(fetch(request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(PWA_CACHE).then(cache => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(request)) || caches.match("./index.html")));
    return;
  }
  event.respondWith(caches.match(request).then(cached => {
    const network = fetch(request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(PWA_CACHE).then(cache => cache.put(request, copy));
      }
      return response;
    });
    return cached || network;
  }));
});
