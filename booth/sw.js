/*
 * Service worker for the v2 booth.
 *
 * Why it exists at all: the first booth's worker has the whole site as its
 * scope, this folder included, and serves most files cache-first. This one is
 * registered from this folder -- the more specific scope wins -- so the new
 * booth is never handed a stale copy of itself.
 *
 * Its own code is fetched from the network first, with the cache as the
 * fallback when the hall's Wi-Fi is gone. Only the face-detection runtime
 * (large, never changes) is cache-first.
 */
var BUILD = 2;
var CACHE = 'booth2-v' + BUILD;
var V = '?v=' + BUILD;
var SHELL = [
  './', 'app.css' + V, 'app.js' + V, 'share.js' + V, 'faces.js' + V, 'qrcode.js' + V,
  'icon-180.png' + V, 'props/manifest.json' + V,
  'props/crown-gold-rose.webp' + V, 'props/crown-gold-fuchsia.webp' + V,
  'props/tiara-silver-wide.webp' + V, 'props/tiara-silver-arch.webp' + V
];
var FACES = [
  'vendor/tfjs/tf-core.min.js', 'vendor/tfjs/tf-converter.min.js',
  'vendor/tfjs/tf-backend-webgl.min.js', 'vendor/tfjs/tf-backend-cpu.min.js',
  'vendor/tfjs/blazeface.min.js',
  'vendor/tfjs/model/model.json', 'vendor/tfjs/model/group1-shard1of1.bin'
];
var NETWORK_WAIT_MS = 4000;

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // Best effort, one by one: a single miss must not fail the install.
      SHELL.concat(FACES).forEach(function (url) {
        cache.add(new Request(url, { cache: 'reload' })).catch(function () {});
      });
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      // Only this booth's old caches. The other booth's cache is not ours.
      return Promise.all(keys.filter(function (key) {
        return key.indexOf('booth2-') === 0 && key !== CACHE;
      }).map(function (key) { return caches.delete(key); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function store(key, response) {
  if (response && response.ok) {
    var copy = response.clone();
    caches.open(CACHE).then(function (cache) { cache.put(key, copy); }).catch(function () {});
  }
  return response;
}

/* Network first; the cached copy if the network fails, or is so slow that a
   guest would be left looking at nothing. */
function networkFirst(request, key) {
  return caches.open(CACHE).then(function (cache) {
    return cache.match(key).then(function (cached) {
      var fresh = fetch(request).then(function (response) { return store(key, response); });
      if (!cached) return fresh;
      var patience = new Promise(function (resolve) { setTimeout(function () { resolve(cached); }, NETWORK_WAIT_MS); });
      return Promise.race([fresh.catch(function () { return cached; }), patience]);
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  var scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || url.pathname.indexOf(scope.pathname) !== 0) return;

  if (request.mode === 'navigate') {
    // One cached page whatever the query: the name and date ride in the link.
    event.respondWith(networkFirst(request, scope.href));
    return;
  }
  if (url.pathname.indexOf('/vendor/') !== -1) {
    event.respondWith(caches.open(CACHE).then(function (cache) {
      return cache.match(request).then(function (hit) {
        return hit || fetch(request).then(function (response) { return store(request, response); });
      });
    }));
    return;
  }
  event.respondWith(networkFirst(request, request));
});
