const CACHE_NAME = "wafu-clock-compat-v2";
const REMOTE_FONT_URLS = [
  "https://unpkg.com/dseg@0.46.0/fonts/DSEG7-Modern/DSEG7Modern-Regular.woff2",
];
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.mjs",
  "./bootstrap.js",
  "./modern-entry.mjs",
  "./shared/config.js",
  "./legacy/",
  "./legacy/index.html",
  "./legacy/style.css",
  "./legacy/clock.js",
  "./manifest.json",
  "./icon.svg",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
  "./assets/vendor/iro.min.js",
  "./assets/settings-trigger.png",
  "./assets/fonts/dseg7-classic-mini-bold.woff2",
  "./assets/fonts/ibm-plex-mono-latin-400-normal.woff2",
  "./assets/fonts/rajdhani-latin-500-normal.woff2",
  "./assets/fonts/rajdhani-latin-700-normal.woff2",
  "./assets/fonts/noto-sans-jp-japanese-400-normal.woff2",
  "./scripts/browser-features.mjs",
  "./scripts/clock-app.mjs",
  "./scripts/constants.mjs",
  "./scripts/formatters.mjs",
  "./scripts/kanji-conversion.mjs",
  "./vendor/text-transform.mjs",
  "./vendor/kanji-fallback.mjs",
  "./scripts/render.mjs",
  "./scripts/random-colors.mjs",
  "./scripts/radix.mjs",
  "./scripts/time-systems.mjs",
  "./scripts/services.mjs",
  "./scripts/settings.mjs",
  "./scripts/settings-ui.mjs",
  "./scripts/color-controls.mjs",
  ...REMOTE_FONT_URLS,
];

const PRECACHE_URL_SET = new Set(
  PRECACHE_URLS.map((url) => new URL(url, self.location.href).href),
);

function reconcileActiveCache() {
  return caches.open(CACHE_NAME).then(async (cache) => {
    const requests = await cache.keys();
    await Promise.all(
      requests
        .filter((request) => !PRECACHE_URL_SET.has(request.url))
        .map((request) => cache.delete(request)),
    );
  });
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Keep the local app shell install-atomic. The external font is an
      // enhancement: a transient CDN outage must not prevent PWA updates.
      const localUrls = PRECACHE_URLS.filter((url) => !REMOTE_FONT_URLS.includes(url));
      await cache.addAll(
        localUrls.map((url) =>
          new Request(new URL(url, self.location.href), { cache: "reload" }),
        ),
      );
      await Promise.all(REMOTE_FONT_URLS.map(async (url) => {
        try {
          await cache.add(new Request(url, { cache: "reload" }));
        } catch (error) {
          console.warn("Optional remote font precache failed", error);
        }
      }));
    }).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((cacheName) => cacheName.startsWith("wafu-clock-") && cacheName !== CACHE_NAME)
            .map((cacheName) => caches.delete(cacheName)),
        ),
      ),
      reconcileActiveCache(),
    ]).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") {
    return;
  }

  const requestUrl = new URL(event.request.url);
  const isAllowedRemoteFont = REMOTE_FONT_URLS.includes(requestUrl.href);
  if (requestUrl.origin !== self.location.origin && !isAllowedRemoteFont) {
    return;
  }

  if (isAllowedRemoteFont) {
    event.respondWith(
      caches.match(event.request).then((cachedResponse) => {
        if (cachedResponse) return cachedResponse;
        return fetch(event.request).then((networkResponse) => {
          if (!networkResponse || !networkResponse.ok) {
            return networkResponse;
          }
          const responseToCache = networkResponse.clone();
          const cacheUpdate = caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(event.request, responseToCache));
          if (typeof event.waitUntil === "function") {
            event.waitUntil(cacheUpdate);
          }
          return networkResponse;
        });
      }),
    );
    return;
  }

  const isNetworkFirst = event.request.mode === "navigate" ||
    ["document", "script", "style"].includes(event.request.destination) ||
    /\.(?:html?|css|m?js)$/i.test(requestUrl.pathname);
  const matchOptions = { ignoreSearch: event.request.mode === "navigate" };
  const cacheNetworkResponse = (networkResponse) => {
    if (networkResponse && networkResponse.status === 200) {
      const responseToCache = networkResponse.clone();
      const cacheUpdate = caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseToCache));
      if (typeof event.waitUntil === "function") {
        event.waitUntil(cacheUpdate);
      }
    }
    return networkResponse;
  };

  if (isNetworkFirst) {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse.ok) return cacheNetworkResponse(networkResponse);
          return caches.match(event.request, matchOptions).then((cachedResponse) => cachedResponse || networkResponse);
        })
        .catch(() => caches.match(event.request, matchOptions).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          throw new Error("Network unavailable and no cached response");
        })),
    );
    return;
  }

  event.respondWith(
    caches.match(event.request, matchOptions).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;
      return fetch(event.request).then(cacheNetworkResponse);
    }),
  );
});
