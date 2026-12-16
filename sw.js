const CACHE_NAME = "golden-eagle-pwa-v6";
const APP_SHELL = [
  "/football.html",
  "/market-square.html",
  "/manifest.json",
  "/Image/icon-192.png",
  "/Image/icon-512.png",
  "/Image/icon-maskable-512.png",
  "/Image/app-logo.jpg",
  "/Image/logo.jpg"
];
const RUNTIME_ORIGINS = new Set([
  "https://cdn.tailwindcss.com",
  "https://cdnjs.cloudflare.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
  "https://cdn.jsdelivr.net"
]);
const OFFLINE_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Offline</title>
  <style>
    html,body{margin:0;min-height:100%;background:#000;color:#9ca3af}
    body{display:flex;min-height:100dvh;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;font-family:Arial,sans-serif}
    p{margin:0;text-align:center;font-size:13px;line-height:1.6}
  </style>
</head>
<body><p>You’re offline. Check your internet connection and try again.</p></body>
</html>`;

async function cacheResponse(cacheName, request, response) {
  if (response && (response.ok || response.type === "opaque")) {
    const cache = await caches.open(cacheName);
    await cache.put(request, response.clone());
  }
  return response;
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  return cacheResponse(CACHE_NAME, request, response);
}

async function staleWhileRevalidate(request) {
  const cached = await caches.match(request);
  const update = fetch(request)
    .then(response => cacheResponse(CACHE_NAME, request, response))
    .catch(() => null);
  return cached || await update || Response.error();
}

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
  const requestUrl = new URL(event.request.url);
  if (event.request.method !== "GET") return;
  if (requestUrl.origin !== self.location.origin &&
      !RUNTIME_ORIGINS.has(requestUrl.origin)) return;
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).catch(() => new Response(OFFLINE_PAGE, {
      status: 503,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store"
      }
    })));
    return;
  }
  if (requestUrl.origin !== self.location.origin) {
    event.respondWith(cacheFirst(event.request));
    return;
  }
  event.respondWith(staleWhileRevalidate(event.request));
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
