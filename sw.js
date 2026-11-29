// HB 은행앱 서비스 워커: 오프라인 열림 보장(Tesseract 한국어 OCR 엔진 포함) + 캡처 공유(Web Share Target) 폰 안 처리
const CACHE_NAME = 'hb-money-shell-v5';
const SHELL_FILES = [
  './',
  'index.html',
  'calc.js',
  'ocr_xlsx.js',
  'quotes.js',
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

function saveSharedImageToIDB(file) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('hb_money_db', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put({
        blob: file,
        name: file.name || 'capture.png',
        type: file.type || 'image/png',
        at: new Date().toISOString()
      }, 'shared_capture');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  });
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    for (const f of SHELL_FILES) {
      try { await cache.add(new Request(f, { cache: 'reload' })); } catch (_) {}
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k.startsWith('hb-money-shell-') && k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  if (event.request.method === 'POST' && url.origin === self.location.origin && url.searchParams.has('share-target')) {
    event.respondWith((async () => {
      try {
        const form = await event.request.formData();
        let file = form.get('image');
        if (!file) {
          for (const [, v] of form.entries()) {
            if (v && typeof v === 'object' && 'size' in v) { file = v; break; }
          }
        }
        if (file) await saveSharedImageToIDB(file);
      } catch (_) {}
      return Response.redirect('./#v=capture&shared=1', 303);
    })());
    return;
  }

  if (event.request.method !== 'GET') return;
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
