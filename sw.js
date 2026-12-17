// HB뱅크 서비스 워커: 오프라인 열림 보장 전용(Tesseract 한국어 OCR 엔진 포함 · OS 공유 POST/매니페스트 재작성 없음)
const CACHE_NAME = 'hb-money-shell-v45';
const CACHE_PREFIX = 'hb-money-shell-';
const SHELL_FILES = [
  './',
  'index.html',
  'calc.js',
  'subs.js',
  'plan.js',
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

// 43판까지의 화면은 새 판을 적용할 줄 몰라 계속 옛 판에 머무른다. 그때만 여기서 한 번 넘긴다.
// 44판부터는 화면이 입력·저장 여부를 보고 스스로 바꾸므로 서비스 워커가 끼어들지 않는다.
const FIRST_SELF_UPDATING_BUILD = 44;
async function hasLegacyShell() {
  return (await caches.keys()).some(k => {
    const m = k.startsWith(CACHE_PREFIX) && /^v(\d+)/.exec(k.slice(CACHE_PREFIX.length));
    return Boolean(m) && Number(m[1]) < FIRST_SELF_UPDATING_BUILD;
  });
}

// 44판부터의 화면은 열리자마자 'hb-self-update' 잠금을 쥔다. 그런 화면이 하나라도 열려 있으면 아무 창도 강제로 다시 열지 않는다
// (어느 창이 새 방식인지 서비스 워커에서 가릴 방법이 없다. 남은 옛 창은 다음에 열 때 새 판이 된다).
async function legacyClients() {
  if (!(await hasLegacyShell())) return [];
  const held = (await self.navigator.locks.query()).held || [];
  if (held.some(l => l.name === 'hb-self-update')) return [];
  const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return list.filter(c => c.url.startsWith(self.registration.scope));
}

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
    const existingClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (existingClients.length === 0 || (await legacyClients()).length > 0) {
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
    const keys = await caches.keys();
    const legacy = await legacyClients();
    if (await isShellCacheComplete(CACHE_NAME)) {
      await Promise.all(
        keys
          .filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME)
          .map(k => caches.delete(k))
      );
    }
    await self.clients.claim();
    // navigate()는 활성화가 끝나야 진행되므로 기다리지 않는다(기다리면 서로 멈춘다).
    for (const c of legacy) {
      c.navigate(c.url).catch(() => {});
    }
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

// BUILD 42: 시세·분석 알림 웹 푸시(아침 요약 · 보유 변동 · 20일 예산 제안 · 기본 중요도, 버튼/외부 이동/금액 노출 없음)
const SAFE_PUSH_URL_RE = /^\.\/(?:#v=(?:home|subs|todo|feed|stocks|set))?$/;
const SAFE_PUSH_TAG_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const DEFAULT_PUSH_TITLE = 'HB뱅크 알림';
const DEFAULT_PUSH_BODY = '새 시세·분석 알림이 있어요 · 앱에서 확인해 주세요';
const ALLOWED_PUSH_TITLES = Object.freeze({
  morning_summary: 'HB뱅크 아침 요약',
  holding_move: 'HB뱅크 보유 변동',
  budget_tip: 'HB뱅크 예산 제안'
});
const PUSH_FORBIDDEN_MONEY_RE = /(?:\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d+)?\s*(?:원|천원|만원|억원|조원|달러|불|센트|유로|엔|위안|파운드)|[₩￦$€£¥￥¢]\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*[₩￦$€£¥￥¢]|\b(?:USD|KRW|EUR|JPY|GBP|CNY|RMB|HKD|TWD|AUD|CAD|CHF|SGD|USDT|USDC|BTC|ETH)\s*[:=\-]?\s*\d+(?:[.,]\d+)?|\b(?:US|HK|NT|CA|AU|SG)\$\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:USD|KRW|EUR|JPY|GBP|CNY|RMB|HKD|TWD|AUD|CAD|CHF|SGD|USDT|USDC|BTC|ETH)\b|(?<![A-Za-z0-9.])\d+\.\d+(?!\s*%)(?![A-Za-z]))/i;
const PUSH_FORBIDDEN_EXTRA_RE = /(?:\d{3,}-\d{2,}|\d{8,}|결제\s*(?:승인|완료|취소|알림)|일시불|할부|출금|입금|잔액|잔여\s*한도|승인\s*번호|계좌\s*번호|카드\s*번호|인증\s*번호|보안\s*코드|매수\s*추천|매도\s*추천|추천\s*종목|시장\s*뉴스|속보|즉시\s*매수|즉시\s*매도|자동\s*주문|송금\s*하기|이체\s*하기|\(광고\)|\[광고\])/i;
const PUSH_BODY_PATTERNS = Object.freeze({
  morning_summary: /^(?:시세·분석 알림 연결 확인 · 금액은 앱에서 확인|보유 \d{1,3}종목(?: · 최대 변동 [+-]?\d{1,3}\.\d%)? · 20일 주기\(\d{1,2}\/20~\d{1,2}\/19\) \d{1,2}일차(?: · 예정 \d{1,3}건)? · 금액은 앱에서 확인)$/,
  holding_move: /^(?:보유 종목|보유종목\((?:\d{6}|[A-Z]{1,6}(?:\.[A-Z]{1,2})?)\)|[가-힣A-Za-z0-9&._\-()+ ]{1,36}\((?:\d{6}|[A-Z]{1,6}(?:\.[A-Z]{1,2})?)\)) [+-]\d{1,3}\.\d% 변동 · 앱에서 보유 현황 확인$/,
  budget_tip: /^(?:(?:새 20일 주기\(\d{1,2}\/20~\d{1,2}\/19\) 시작|다음 20일 주기\(\d{1,2}\/20~\d{1,2}\/19\) D-[1-3])(?: · 예정 \d{1,3}건)? · 앱에서 예산 확인|20일 주기\(\d{1,2}\/20~\d{1,2}\/19\) \d{1,2}일차 · 지출 페이스 \d{1,3}% · 앱에서 지출 점검|20일 주기\(\d{1,2}\/20~\d{1,2}\/19\) 3일 내 예정 \d{1,3}건 · 앱에서 구독 확인)$/
});

function fallbackPushPayload() {
  return {
    title: DEFAULT_PUSH_TITLE,
    body: DEFAULT_PUSH_BODY,
    tag: 'hb-money-push',
    url: './'
  };
}

function parsePushPayload(event) {
  if (!event || !event.data || typeof event.data.json !== 'function') {
    return fallbackPushPayload();
  }
  let parsed = null;
  try {
    parsed = event.data.json();
  } catch (_) {
    // 일반 텍스트·손상 JSON 등 형식 밖 입력은 그대로 띄우지 않고 고정 문구만 표시
    return fallbackPushPayload();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1) {
    return fallbackPushPayload();
  }
  for (const fk of ['actions', 'raw', 'account', 'balance', 'amount', 'price', 'value', 'qty', 'avg']) {
    if (Object.prototype.hasOwnProperty.call(parsed, fk)) {
      return fallbackPushPayload();
    }
  }
  const kind = typeof parsed.kind === 'string' ? parsed.kind : '';
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_PUSH_TITLES, kind)) {
    return fallbackPushPayload();
  }
  const title = typeof parsed.title === 'string' ? parsed.title : '';
  const body = typeof parsed.body === 'string' ? parsed.body : '';
  if (title !== ALLOWED_PUSH_TITLES[kind]) {
    return fallbackPushPayload();
  }
  if (!body || body.length > 120 || /[\r\n\t]/.test(body)) {
    return fallbackPushPayload();
  }
  const combined = `${title} ${body}`;
  if (PUSH_FORBIDDEN_MONEY_RE.test(combined) || PUSH_FORBIDDEN_EXTRA_RE.test(combined)) {
    return fallbackPushPayload();
  }
  const bodyRe = PUSH_BODY_PATTERNS[kind];
  if (!bodyRe || !bodyRe.test(body)) {
    return fallbackPushPayload();
  }
  if (kind === 'holding_move') {
    const labelPart = body.replace(/ [+-]\d{1,3}\.\d% 변동 · 앱에서 보유 현황 확인$/, '');
    const nameBeforeCode = labelPart.replace(/\((?:\d{6}|[A-Z]{1,6}(?:\.[A-Z]{1,2})?)\)$/, '');
    if (/\d{5,}/.test(nameBeforeCode)) {
      return fallbackPushPayload();
    }
  }
  const tag = (typeof parsed.tag === 'string' && SAFE_PUSH_TAG_RE.test(parsed.tag)) ? parsed.tag : 'hb-money-push';
  const url = (typeof parsed.url === 'string' && SAFE_PUSH_URL_RE.test(parsed.url)) ? parsed.url : './';
  return { title, body, tag, url };
}

self.addEventListener('push', event => {
  const msg = parsePushPayload(event);
  event.waitUntil(
    self.registration.showNotification(msg.title, {
      body: msg.body,
      icon: 'icon-192.png',
      badge: 'favicon-64.png',
      tag: msg.tag,
      data: { url: msg.url }
    })
  );
});

self.addEventListener('notificationclick', event => {
  if (event && event.notification && typeof event.notification.close === 'function') {
    event.notification.close();
  }
  const rawUrl = event && event.notification && event.notification.data && typeof event.notification.data.url === 'string'
    ? event.notification.data.url
    : './';
  const safeRel = SAFE_PUSH_URL_RE.test(rawUrl) ? rawUrl : './';
  const targetUrl = new URL(safeRel, self.location.href).href;

  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      try {
        if (new URL(client.url).origin === self.location.origin) {
          if (typeof client.postMessage === 'function') {
            client.postMessage({ type: 'HB_PUSH_NAV', url: safeRel });
          }
          if (typeof client.focus === 'function') {
            return await client.focus();
          }
        }
      } catch (_) {}
    }
    if (self.clients && typeof self.clients.openWindow === 'function') {
      return self.clients.openWindow(targetUrl);
    }
  })());
});
