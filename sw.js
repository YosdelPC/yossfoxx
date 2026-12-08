/* Service worker de YossFoxx (PWA).
   Solo intercepta GET. No toca POST ni peticiones a otros orígenes
   (panel Pedidos / Apps Script y WhatsApp pasan de largo sin tocarse:
   si no hay conexión, el panel muestra su error/reintento actual). */
'use strict';

var VERSION = 'yossfoxx-v1';
var STATIC_CACHE = VERSION + '-static';
var IMAGE_CACHE = VERSION + '-images';
var FONT_CACHE = VERSION + '-fonts';
var CURRENT_CACHES = [STATIC_CACHE, IMAGE_CACHE, FONT_CACHE];
var MAX_IMAGES = 400;
var COVER_BATCH = 8;

var PRECACHE = [
  '/yossfoxx/',
  '/yossfoxx/manifest.webmanifest',
  '/yossfoxx/imagenes/icon/icon-192.png',
  '/yossfoxx/imagenes/icon/icon-512.png'
];

var FONT_ORIGINS = [
  'https://fonts.googleapis.com',
  'https://fonts.gstatic.com'
];

/* ---------- Precache de portadas (best-effort, en segundo plano) ----------
   Lee la lista de portadas de doc/juegos.json en el mismo origen, por lotes,
   sin bloquear la instalación ni la activación, y tolerando cualquier fallo:
   si la lectura falla, el caché en ejecución de lo ya visto sigue cubriendo. */
var coverPrecacheStarted = false;

function coverUrlsFromCatalog(data) {
  var list = Array.isArray(data) ? data : (data && data.games) || [];
  var urls = [];
  list.forEach(function (game) {
    if (game && typeof game.cover === 'string' && game.cover) {
      try {
        var url = new URL(game.cover, self.location.href);
        if (url.origin === self.location.origin) urls.push(url.href);
      } catch (e) { /* URL inválida: se ignora */ }
    }
  });
  return urls;
}

function precacheCovers() {
  if (coverPrecacheStarted) return Promise.resolve();
  coverPrecacheStarted = true;
  return fetch('doc/juegos.json').then(function (response) {
    if (!response || !response.ok) return;
    return response.json();
  }).then(function (data) {
    if (!data) return;
    var urls = coverUrlsFromCatalog(data);
    var cachePromise = caches.open(IMAGE_CACHE);
    var i = 0;
    function nextBatch() {
      var batch = urls.slice(i, i + COVER_BATCH);
      i += COVER_BATCH;
      if (!batch.length) return Promise.resolve();
      return cachePromise.then(function (cache) {
        return Promise.all(batch.map(function (url) {
          return cache.match(url).then(function (hit) {
            if (hit) return null;
            return fetch(url).then(function (response) {
              if (response && response.ok) return cache.put(url, response);
              return null;
            }).catch(function () { return null; });
          });
        }));
      }).then(nextBatch);
    }
    return nextBatch();
  }).catch(function () { /* best-effort: cualquier fallo se ignora */ });
}

/* ---------- Instalación y activación ---------- */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(STATIC_CACHE).then(function (cache) {
      return cache.addAll(PRECACHE);
    }).then(function () {
      return self.skipWaiting();
    })
  );
  // En segundo plano, sin bloquear la instalación.
  precacheCovers();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (CURRENT_CACHES.indexOf(key) === -1) {
          return caches.delete(key);
        }
        return Promise.resolve();
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
  // Reintento en segundo plano si la instalación no lo completó.
  precacheCovers();
});

// La página puede pedir activar un worker nuevo que esté esperando.
self.addEventListener('message', function (event) {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ---------- Ayudas de caché ---------- */
function trimImageCache() {
  return caches.open(IMAGE_CACHE).then(function (cache) {
    return cache.keys().then(function (keys) {
      if (keys.length <= MAX_IMAGES) return Promise.resolve();
      var extra = keys.slice(0, keys.length - MAX_IMAGES);
      return Promise.all(extra.map(function (request) {
        return cache.delete(request);
      }));
    });
  });
}

/* ---------- Peticiones ---------- */
self.addEventListener('fetch', function (event) {
  var request = event.request;

  // Solo GET y solo http(s): todo lo demás pasa sin interceptar.
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Google Fonts: stale-while-revalidate best-effort; si falla, no rompe nada.
  if (FONT_ORIGINS.indexOf(url.origin) !== -1) {
    event.respondWith(
      caches.open(FONT_CACHE).then(function (cache) {
        return cache.match(request).then(function (cached) {
          var network = fetch(request).then(function (response) {
            if (response && response.ok) cache.put(request, response.clone());
            return response;
          }).catch(function () { return cached; });
          return cached || network;
        });
      })
    );
    return;
  }

  // Cualquier otro origen (Apps Script, WhatsApp, etc.): sin tocar.
  if (url.origin !== self.location.origin) return;

  // Navegación (la página misma): RED PRIMERO, siempre que haya conexión
  // llega el index.html nuevo con el catálogo nuevo; la caché solo es
  // respaldo cuando NO hay red. Ningún flujo sirve HTML viejo con conexión.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(function (response) {
        if (response && response.ok) {
          var copy = response.clone();
          caches.open(STATIC_CACHE).then(function (cache) {
            cache.put(request, copy);
          });
        }
        return response;
      }).catch(function () {
        return caches.match(request).then(function (cached) {
          return cached || caches.match('/yossfoxx/') || caches.match('/yossfoxx/index.html');
        });
      })
    );
    return;
  }

  // Imágenes (portadas): caché primero, con límite generoso.
  if (request.destination === 'image' || /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then(function (cached) {
        if (cached) return cached;
        return fetch(request).then(function (response) {
          if (response && response.ok) {
            var copy = response.clone();
            caches.open(IMAGE_CACHE).then(function (cache) {
              cache.put(request, copy).then(trimImageCache);
            });
          }
          return response;
        });
      })
    );
    return;
  }

  // Cualquier otro GET del mismo origen: red primero, respaldo en caché.
  event.respondWith(
    fetch(request).catch(function () {
      return caches.match(request);
    })
  );
});
