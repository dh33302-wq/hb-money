// HB 은행앱 서비스 워커: 오프라인 열림 보장 전용(Tesseract 한국어 OCR 엔진 포함 · OS 공유 POST/매니페스트 재작성 없음)
const CACHE_NAME = 'hb-money-shell-v39';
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

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    for (const f of SHELL_FILES) {
      try { await cache.add(new Request(f, { cache: 'reload' })); } catch (_) {}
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
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('hb-money-shell-') && k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      const isRoot = url.pathname.endsWith('/');
      const matchReq = isRoot ? './' : event.request;
      const cached = await cache.match(matchReq, { ignoreSearch: true }) || (isRoot ? await cache.match('index.html') : null);
      const networkUpdate = fetch(event.request)
        .then(res => {
          if (res && res.ok) cache.put(matchReq, res.clone());
          return res;
        })
        .catch(() => cached);
      return cached || networkUpdate;
    })
  );
});
