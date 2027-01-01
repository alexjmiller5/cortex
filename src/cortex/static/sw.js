/* Keeps the last copy of each visited page so it opens offline. The network always
 * comes first; review state and edits are handled by cortex.js, never here. */
addEventListener("install", () => skipWaiting());
addEventListener("activate", (event) => event.waitUntil(clients.claim()));
addEventListener("fetch", (event) => {
  const { pathname, origin } = new URL(event.request.url);
  const index = ["/", "/feed", "/list"].includes(pathname);
  if (event.request.method !== "GET" || origin !== location.origin || !(index || /^\/(r|_cortex)\//.test(pathname))) return;
  const key = index ? "/" : pathname;
  event.respondWith((async () => {
    const cache = await caches.open("cortex");
    try {
      const response = await fetch(event.request);
      if (response.status === 200 && response.type === "basic") event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
      return response;
    } catch (error) {
      const copy = await cache.match(key);
      if (copy) return copy;
      if (event.request.mode !== "navigate") throw error;
      return new Response("<!doctype html><meta name=viewport content='width=device-width'><p>You are offline and this page is not saved on this device yet.",
        { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
  })());
});
