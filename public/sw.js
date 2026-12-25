const cacheName = "chemvault-lab-v3";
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
    const previous = (await caches.keys()).filter(key => key !== cacheName && /^chemvault-lab-v\d+$/.test(key));
    await Promise.all(previous.map(key => caches.delete(key)));
    const cache = await caches.open(cacheName);
    const oldLinks = (await cache.keys()).filter((request) => hasImportDetails(new URL(request.url)));
    await Promise.all(oldLinks.map((request) => cache.delete(request)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || /^\/(api|v1)(\/|$)/.test(url.pathname) || event.request.headers.has("Authorization") || url.pathname.startsWith("/auth/") || hasImportDetails(url)) return;

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (!response.ok || /no-store|private/i.test(response.headers.get("Cache-Control") || "")) return response;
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
