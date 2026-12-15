const cacheName = "chemvault-lab-v2";
const offlineAssets = ["/", "/offline.html", "/manifest.webmanifest", "/cv/design.css", "/cv/mark.svg", "/cv/shell.css", "/cv/suite.js", "/lab-theme.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(offlineAssets)));
  self.skipWaiting();
});

function hasImportDetails(url) {
  return url.searchParams.has("filesFileId") || url.searchParams.has("fileName");
}

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const oldLinks = (await cache.keys()).filter((request) => hasImportDetails(new URL(request.url)));
    await Promise.all(oldLinks.map((request) => cache.delete(request)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/") || hasImportDetails(url)) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const clone = response.clone();
        caches.open(cacheName).then((cache) => cache.put(event.request, clone));
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === "navigate") return caches.match("/offline.html");
        return Response.error();
      }),
  );
});
