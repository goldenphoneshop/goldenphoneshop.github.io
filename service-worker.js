const PWA_CACHE = "golden-eagle-pwa-v2";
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
