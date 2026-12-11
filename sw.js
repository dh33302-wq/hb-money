// HB뱅크 서비스 워커: 오프라인 열림 보장 전용(Tesseract 한국어 OCR 엔진 포함 · OS 공유 POST/매니페스트 재작성 없음)
const CACHE_NAME = 'hb-money-shell-v41';
const CACHE_PREFIX = 'hb-money-shell-';
const SHELL_FILES = [
  './',
  'index.html',
  'calc.js',
  'subs.js',
  'quotes.js',
  'storage.js',
  'reducer.js',
  'store.js',
  'sync.js',
  'ui_dom.js',
  'ocr_xlsx.js',
  'feed.js',
  'feed_config.js',
  'manifest.webmanifest',
  'version.json',
  'icon-192.png',
  'icon-512.png',
  'icon-mask-192.png',
  'icon-mask-512.png',
  'apple-touch-icon.png',
  'favicon-64.png',
  'favicon-32.png',
  'vendor/ocr/tesseract.min.js',
  'vendor/ocr/worker.min.js',
  'vendor/ocr/tesseract-core-simd-lstm.wasm.js',
  'vendor/ocr/tesseract-core-lstm.wasm.js',
  'vendor/ocr/lang/kor.traineddata',
  'vendor/ocr/lang/eng.traineddata'
];

async function fetchShellResponse(path) {
  const req = new Request(path, { cache: 'reload' });
  const res = await fetch(req);
  if (!res || !res.ok || res.status === 206 || res.type === 'opaque' || res.redirected) {
    throw new Error(`SW precache failed: ${path} (${res ? res.status : 'no-response'})`);
  }
  if (res.url && new URL(res.url).origin !== self.location.origin) {
    throw new Error(`SW precache cross-origin redirect: ${path}`);
  }
  return { req, res };
}

async function isShellCacheComplete(cacheName) {
  if (!(await caches.has(cacheName))) return false;
  const cache = await caches.open(cacheName);
  const matches = await Promise.all(SHELL_FILES.map(f => cache.match(new Request(f), { ignoreVary: true })));
  return matches.every(Boolean);
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const tmpName = `${CACHE_NAME}-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const existedBefore = await caches.has(CACHE_NAME);
    const tmpCache = await caches.open(tmpName);
    let committedToTarget = false;
    try {
      for (const f of SHELL_FILES) {
        const { req, res } = await fetchShellResponse(f);
        await tmpCache.put(req, res);
      }
      const cache = await caches.open(CACHE_NAME);
      committedToTarget = true;
      for (const f of SHELL_FILES) {
        const req = new Request(f);
        const staged = await tmpCache.match(req, { ignoreVary: true });
        if (!staged) {
          throw new Error(`SW precache missing staged entry: ${f}`);
        }
        await cache.put(req, staged);
      }
      if (!(await isShellCacheComplete(CACHE_NAME))) {
        throw new Error('SW precache verification failed');
      }
    } catch (err) {
      if (committedToTarget && !existedBefore) {
        await caches.delete(CACHE_NAME).catch(() => {});
      }
      throw err;
    } finally {
      await caches.delete(tmpName).catch(() => {});
    }
    // 구판 탭을 중간에 강제 교체하지 않도록 기존 열린 클라이언트(미제어 포함)가 없을 때만 즉시 활성화한다.
    const existingClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (existingClients.length === 0) {
      await self.skipWaiting();
    }
  })());
});

self.addEventListener('message', event => {
  if (event && event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    if (await isShellCacheComplete(CACHE_NAME)) {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      );
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    try {
      const cache = await caches.open(CACHE_NAME);
      const scopePath = new URL('./', self.location.href).pathname;
      const isRoot = url.pathname === scopePath;
      const matchReq = isRoot ? './' : event.request;
      const cached = await cache.match(matchReq, { ignoreSearch: true, ignoreVary: true }) || (isRoot ? await cache.match('index.html', { ignoreVary: true }) : null);
      if (cached) return cached;
    } catch (_) {}
    return fetch(event.request);
  })());
});
