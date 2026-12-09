const CACHE_NAME = "golden-eagle-pwa-v4";
const APP_SHELL = [
  "/",
  "/index.html",
  "/football.html",
  "/market-square.html",
  "/manifest.json",
  "/Image/icon-192.png",
  "/Image/icon-512.png",
  "/Image/icon-maskable-512.png",
  "/Image/app-logo.jpg"
];

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE_NAME)
    .then(cache => cache.addAll(APP_SHELL))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", event => {
  event.waitUntil(caches.keys()
    .then(keys => Promise.all(keys
      .filter(key => key.startsWith("golden-eagle-pwa-") && key !== CACHE_NAME)
      .map(key => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" ||
      new URL(event.request.url).origin !== self.location.origin) return;
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request)
      .then(response => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(async () => (await caches.match(event.request)) ||
        caches.match("/index.html")));
    return;
  }
  event.respondWith(caches.match(event.request).then(cached => cached ||
    fetch(event.request).then(response => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(event.request, copy));
      }
      return response;
    })));
});

self.addEventListener("push", event => {
    let payload = {};
    if (event.data) {
      try { payload = event.data.json(); }
      catch (error) { payload = { body: event.data.text() }; }
    }
    const data = payload.data || payload;
    const title = payload.title || data.title || "New Golden Eagle message";
    event.waitUntil(self.registration.showNotification(title, {
      body: payload.body || data.body || "Tap to open the conversation.",
      icon: "/Image/icon-192.png",
      badge: "/Image/icon-192.png",
      tag: data.tag || (data.groupId ? `group-${data.groupId}` : "golden-chat"),
      data
    }));
});

self.addEventListener("notificationclick", event => {
    event.notification.close();
    const data = event.notification.data || {};
    const target = data.groupId
      ? `/index.html?group=${encodeURIComponent(data.groupId)}&groupChat=1`
      : data.chatId
        ? `/index.html?chat=${encodeURIComponent(data.otherUid || "")}`
        : "/index.html";
    event.waitUntil(self.clients.matchAll({
      type: "window",
      includeUncontrolled: true
    }).then(async clients => {
      const client = clients.find(item =>
        new URL(item.url).origin === self.location.origin);
      if (client) {
        await client.navigate(target);
        await client.focus();
        return;
      }
      return self.clients.openWindow(target);
    }));
});
