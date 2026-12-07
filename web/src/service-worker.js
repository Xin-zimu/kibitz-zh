// kibitz service worker — makes the app installable and fast, without ever
// serving a stale shell. Strategy:
//   • the whole app shell (navigations, the WASM core, JS/CSS/icons) is served
//     NETWORK-FIRST: fresh when online, so a deploy is never served stale and a
//     user can't run a fresh index.html against an old cached app.js. The cache
//     is only an offline fallback. Responses marked private or no-store
//     (for example, behind Basic Auth) are never written to Cache Storage.
//   • /ws (the relay WebSocket) is never touched — it isn't a fetch anyway.
// The relay stays a blind static server; this file adds no network behaviour of
// its own, only caching of what the page already requests.
//
// The asset compressor replaces this with the build's shell fingerprint.
const CACHE = "kibitz-shell-build";

// The small shell precached on install so an installed app opens offline. The
// ~9MB WASM core is intentionally NOT precached — it caches on first fetch.
const SHELL = [
  "/",
  "style.css",
  "app.js",
  "i18n.js",
  "i18n-core.js",
  "board.js",
  "bgboard.js",
  "c4board.js",
  "gomokuboard.js",
  "gomokupboard.js",
  "hexboard.js",
  "dotsboard.js",
  "weiqiboard.js",
  "xiangqiboard.js",
  "ginboard.js",
  "checkersboard.js",
  "reversiboard.js",
  "bsboard.js",
  "fx.js",
  "wasm_exec.js",
  "manifest.json",
  "icon-192.png",
  "icon-512.png",
  "icon-512-maskable.png",
  "apple-touch-icon.png",
  "author.png",
];

self.addEventListener("install", (e) => {
  self.skipWaiting();
  e.waitUntil(primeShell().catch(() => {}));
});

async function primeShell() {
  // The worker URL is public even on the Basic Auth deployment. Its response
  // policy tells us whether precaching is permitted without probing private URLs.
  const policy = await fetch(self.location.href, { cache: "no-store", credentials: "omit" });
  await policy.body?.cancel();
  if (!policy.ok || excludesCaching(policy)) return;
  const cache = await caches.open(CACHE);
  // One missing asset must not fail the whole install.
  await Promise.allSettled(SHELL.map(async (url) => {
    const response = await fetch(url, { cache: "reload" });
    const write = store(cache, url, response);
    await Promise.all([write, response.body?.cancel()]);
  }));
}

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith("kibitz-shell-") && k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // let cross-origin pass through
  const asset = url.pathname.slice(1);
  if (req.mode !== "navigate" && !SHELL.includes(asset) && !/^kibitz\.wasm(?:\.parts\.json|\.part[0-5])?$/.test(asset)) return;
  e.respondWith(networkFirst(e)); // whole shell is network-first
});

// networkFirst: fresh when online (a deploy is picked up immediately), cache as
// the offline fallback — for navigations, fall back to the cached shell root.
async function networkFirst(event) {
  const req = event.request;
  const cache = await caches.open(CACHE);
  let res;
  try {
    res = await fetch(req);
  } catch (err) {
    const hit = (await cache.match(req)) || (req.mode === "navigate" && (await cache.match("/")));
    if (hit) return hit;
    throw err;
  }
  event.waitUntil(store(cache, req, res));
  return res;
}

async function store(cache, req, res) {
  try {
    if (excludesCaching(res)) {
      await cache.delete(req);
    } else if (res.ok && res.status !== 206) {
      await cache.put(req, res.clone());
    }
  } catch {
    // Cache quota and storage errors can't break network delivery.
  }
}

function excludesCaching(res) {
  const directives = (res.headers.get("Cache-Control") || "").split(",").map((part) => part.trim().toLowerCase());
  return res.status === 401 || res.status === 403 || directives.includes("no-store") || directives.includes("private");
}

// ---- turn notifications ----------------------------------------------------
// Pushes are payload-free ("your turn" wakes only — no game content ever leaves
// the device), so every push shows the same generic notification. If a kibitz
// window is already focused, skip it: the player is looking at the board.
self.addEventListener("push", (e) => {
  e.waitUntil(
    (async () => {
      const clis = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      if (clis.some((c) => c.focused || c.visibilityState === "visible")) return;
      await self.registration.showNotification("kibitz", {
        body: "Your turn.",
        icon: "icon-192.png",
        badge: "icon-192.png",
        tag: "kibitz-turn", // coalesce: one "your turn" at a time
        renotify: true,
      });
    })()
  );
});

// Tapping the notification focuses an existing kibitz window or opens one.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    (async () => {
      const clis = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const c of clis) {
        if ("focus" in c) return c.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow("/");
    })()
  );
});
