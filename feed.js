// HB뱅크 BUILD 37 · PC 자동 자료(암호문) 받기·풀기·검증 모듈 (브라우저·Node 공용)
// 대표 결정(2026-12-10, S7-7 '나'): PC가 AES-256-GCM으로 잠근 요약을 비공개 Drive에 올리고, 폰이 풀어서 본다.
// 절대 규칙
// - 키는 PC(DPAPI 보호 파일)와 이 폰(IndexedDB, 꺼낼 수 없는 CryptoKey)에만 있다. 이 코드는 키를 화면·기록·네트워크로 내보내지 않는다.
// - 풀린 내용은 저장소의 단일 쓰기 경로(SYNC_INGRESS → 잠금 안 최신본 읽기 → 리듀서 → 쓰기)로만 반영한다.
// - Drive에서 받는 것은 암호문뿐이고, 밖으로 보내는 것은 Drive 접근 토큰뿐이다(금액·개인 자료 송신 0).
// - 이 코드 파일에는 예시 돈 숫자를 두지 않는다.
(function (root) {
  'use strict';

  const FEED_SCHEMA = 'hb-money-feed/1';
  const ENVELOPE_VER = 1;
  const KEY_PREFIX = 'HBK1';
  const FEED_FILE_NAME = 'hb_money_feed.enc';
  const MAX_ENVELOPE_CHARS = 12 * 1024 * 1024;
  const MAX_PLAIN_BYTES = 6 * 1024 * 1024; // 글자 수 한도(리듀서 2MB)는 PC가 맞춰 보낸다

  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const TOKEN_SS_KEY = 'hbFeedDriveToken';
  const OAUTH_STATE_SS_KEY = 'hbFeedOAuthState';
  const SILENT_TRY_LS_KEY = 'hbFeedSilentTryAt';

  const subtle = () => {
    const c = (typeof globalThis !== 'undefined' && globalThis.crypto) ? globalThis.crypto : null;
    if (!c || !c.subtle) throw new Error('이 기기에서 암호 기능(WebCrypto)을 쓸 수 없어요');
    return c.subtle;
  };

  // ── 바이트·문자 변환 (Node·브라우저 공용, 큰 배열은 나눠서)
  function bytesToB64(u8) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    const s = atob(String(b64 || ''));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function b64urlToBytes(t) {
    let s = String(t || '').replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    return b64ToBytes(s);
  }
  function bytesToB64url(u8) {
    return bytesToB64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function hex(u8) {
    return Array.from(u8, b => b.toString(16).padStart(2, '0')).join('');
  }
  const enc = new TextEncoder();
  const dec = new TextDecoder('utf-8', { fatal: true });

  async function streamBytes(u8, transform) {
    const stream = new Blob([u8]).stream().pipeThrough(transform);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  async function gzip(u8) { return streamBytes(u8, new CompressionStream('gzip')); }
  async function gunzip(u8, limit) {
    const out = await streamBytes(u8, new DecompressionStream('gzip'));
    if (out.length > limit) throw new Error('풀린 자료가 너무 커요');
    return out;
  }

  async function keyIdOf(rawKey) {
    const h = new Uint8Array(await subtle().digest('SHA-256', rawKey));
    return hex(h.subarray(0, 8));
  }

  async function importRawKey(rawKey, extractable) {
    if (!(rawKey instanceof Uint8Array) || rawKey.length !== 32) throw new Error('키 길이가 맞지 않아요');
    return subtle().importKey('raw', rawKey, { name: 'AES-GCM' }, Boolean(extractable), ['encrypt', 'decrypt']);
  }

  // ── 키 글(QR 내용) 형식: HBK1.<32바이트 b64url>.<확인용 8자리>
  async function parseKeyText(text) {
    const t = String(text || '').trim();
    const m = /^HBK1\.([A-Za-z0-9_-]{43})\.([0-9a-f]{8})$/.exec(t);
    if (!m) return { ok: false, reason: 'format' };
    const raw = b64urlToBytes(m[1]);
    if (raw.length !== 32) return { ok: false, reason: 'length' };
    const kid = await keyIdOf(raw);
    if (kid.slice(0, 8) !== m[2]) return { ok: false, reason: 'checksum' };
    return { ok: true, raw, kid };
  }

  async function makeKeyText(raw) {
    const kid = await keyIdOf(raw);
    return `${KEY_PREFIX}.${bytesToB64url(raw)}.${kid.slice(0, 8)}`;
  }

  // ── 봉투(암호문) 형식: {"hbfeed":1,"alg":"AES-256-GCM","z":"gzip","kid":"…","iv":"…","ct":"…"}
  async function seal(rawKey, feedObj) {
    const key = await importRawKey(rawKey, false);
    const kid = await keyIdOf(rawKey);
    const plain = enc.encode(JSON.stringify(feedObj));
    if (plain.length > MAX_PLAIN_BYTES) throw new Error('자료가 너무 커요');
    const z = await gzip(plain);
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const aad = enc.encode(`hbfeed${ENVELOPE_VER}|${kid}`);
    const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, z));
    return JSON.stringify({ hbfeed: ENVELOPE_VER, alg: 'AES-256-GCM', z: 'gzip', kid, iv: bytesToB64(iv), ct: bytesToB64(ct) });
  }

  function parseEnvelope(text) {
    const t = String(text || '');
    if (!t || t.length > MAX_ENVELOPE_CHARS) return { ok: false, reason: 'size' };
    let env;
    try { env = JSON.parse(t); } catch (_) { return { ok: false, reason: 'not_json' }; }
    const keys = env && typeof env === 'object' && !Array.isArray(env) ? Object.keys(env).sort().join(',') : '';
    if (keys !== 'alg,ct,hbfeed,iv,kid,z') return { ok: false, reason: 'shape' };
    if (env.hbfeed !== ENVELOPE_VER || env.alg !== 'AES-256-GCM' || env.z !== 'gzip') return { ok: false, reason: 'version' };
    if (!/^[0-9a-f]{16}$/.test(env.kid) || typeof env.iv !== 'string' || typeof env.ct !== 'string') return { ok: false, reason: 'shape' };
    return { ok: true, env };
  }

  // key: CryptoKey(폰 보관) 또는 Uint8Array(raw, PC·시험)
  async function open(key, envelopeText, expectedKid) {
    const p = parseEnvelope(envelopeText);
    if (!p.ok) return { ok: false, reason: 'envelope_' + p.reason };
    const env = p.env;
    if (expectedKid && env.kid !== expectedKid) return { ok: false, reason: 'wrong_key' };
    let cryptoKey = key;
    if (key instanceof Uint8Array) {
      const kid = await keyIdOf(key);
      if (kid !== env.kid) return { ok: false, reason: 'wrong_key' };
      cryptoKey = await importRawKey(key, false);
    }
    let z;
    try {
      const iv = b64ToBytes(env.iv);
      if (iv.length !== 12) return { ok: false, reason: 'envelope_shape' };
      const aad = enc.encode(`hbfeed${ENVELOPE_VER}|${env.kid}`);
      z = new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, cryptoKey, b64ToBytes(env.ct)));
    } catch (_) {
      return { ok: false, reason: 'decrypt_failed' };
    }
    let obj;
    try {
      obj = JSON.parse(dec.decode(await gunzip(z, MAX_PLAIN_BYTES)));
    } catch (_) {
      return { ok: false, reason: 'plain_corrupt' };
    }
    const v = validateFeed(obj);
    if (!v.ok) return { ok: false, reason: 'invalid_feed:' + v.reason };
    const ret = { ok: true, feed: obj, kid: env.kid };
    if (v.planDropped) {
      ret.planDropped = true;
      ret.planDropReason = v.planDropReason;
    }
    if (v.clsDropped) {
      if (obj && obj.tx && typeof obj.tx === 'object') delete obj.tx.cls;
      ret.clsDropped = true;
      ret.clsDropReason = v.clsDropReason;
    }
    return ret;
  }

  // ── 풀린 요약 검증 (모양·크기만, 값의 옳고 그름은 판단하지 않음)
  // 한도는 한 곳: 이 FEED_LIMITS = PC hb_feed.PHONE_LIMITS = 계약 문서(pc_notify/CONTRACT_PC_PHONE.md) 'PHONE_LIMITS' 블록.
  // 셋이 같은지 시험(tests/test_feed_notify.py '한도 한 곳')이 고정한다. PC는 같은 한도로 미리 잘라 보내고 '잘림' 경고를 붙인다.
  const FEED_LIMITS = Object.freeze({
    sourceKind: 40, txRows: 60000, txCols: 16, txCell: 300,
    balances: 300, invest: 300, loans: 100, debts: 100, balEst: 300, holdings: 300, review: 200,
    name: 120, at: 40, code: 20, broker: 40, note: 120, inst: 40, why: 200
  });
  const PLAN_LIMITS = Object.freeze({
    accounts: 40, items: 400, income: 60, id: 64, key: 64, name: 120, at: 40
  });
  const CLS_LIMITS = Object.freeze({
    names: 200, nameLen: 40
  });
  const CLS_GROUPS = new Set(['living', 'fixed', 'hb', 'shared', 'transfer', 'income', 'none']);
  function validateTxCls(rows, cls, planAccCount) {
    if (!cls || typeof cls !== 'object' || Array.isArray(cls)) return { ok: false, reason: 'cls_not_object' };
    if (cls.v !== 1) return { ok: false, reason: 'cls_version' };
    if (!Array.isArray(cls.names) || cls.names.length > CLS_LIMITS.names) return { ok: false, reason: 'cls_names' };
    for (const nm of cls.names) {
      if (!nm || typeof nm !== 'object' || Array.isArray(nm)) return { ok: false, reason: 'cls_name_shape' };
      if (typeof nm.g !== 'string' || !CLS_GROUPS.has(nm.g)) return { ok: false, reason: 'cls_unknown_group' };
      if (typeof nm.n !== 'string' || nm.n.length > CLS_LIMITS.nameLen) return { ok: false, reason: 'cls_name_len' };
      if (nm.c !== undefined && nm.c !== null && (typeof nm.c !== 'string' || nm.c.length > CLS_LIMITS.nameLen)) return { ok: false, reason: 'cls_cat_len' };
      if (nm.r !== undefined && typeof nm.r !== 'boolean') return { ok: false, reason: 'cls_refund_type' };
    }
    if (!Array.isArray(cls.codes) || !Array.isArray(cls.acc)) return { ok: false, reason: 'cls_arrays' };
    const rList = Array.isArray(rows) ? rows : [];
    let hIdx = -1;
    for (let i = 0; i < Math.min(rList.length, 30); i++) {
      const r = (rList[i] || []).map(x => String(x || '').trim());
      if (r.includes('날짜') && r.includes('금액')) { hIdx = i; break; }
    }
    const dataLen = hIdx >= 0 ? Math.max(0, rList.length - (hIdx + 1)) : Math.max(0, rList.length - 1);
    if (cls.codes.length !== dataLen || cls.acc.length !== dataLen) return { ok: false, reason: 'cls_length' };
    const maxAcc = (Number.isInteger(planAccCount) && planAccCount >= 0) ? planAccCount : PLAN_LIMITS.accounts;
    for (let i = 0; i < dataLen; i++) {
      const c = cls.codes[i];
      if (!Number.isInteger(c) || c < 0 || c >= cls.names.length) return { ok: false, reason: 'cls_code_oob' };
      const a = cls.acc[i];
      if (!Number.isInteger(a) || a < -1 || a >= maxAcc) return { ok: false, reason: 'cls_acc_oob' };
    }
    return { ok: true };
  }
  function getPlanModule() {
    if (root && root.HBPlan && typeof root.HBPlan.validateFeedPlan === 'function') return root.HBPlan;
    if (typeof require === 'function') {
      try { return require('./plan.js'); } catch (_) {}
    }
    return null;
  }
  function isValidYmdSimple(s) {
    if (typeof s !== 'string') return false;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return false;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1) return false;
    const leap = (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
    const md = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo];
    return d <= md;
  }
  function validatePlan(p) {
    const pm = getPlanModule();
    if (pm) return pm.validateFeedPlan(p);
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, reason: 'plan_not_object' };
    if (p.v !== 1) return { ok: false, reason: 'plan_version' };
    if (typeof p.fetchedAt !== 'string' || p.fetchedAt.length > PLAN_LIMITS.at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(p.fetchedAt)) return { ok: false, reason: 'plan_fetchedAt' };
    if (!Array.isArray(p.accounts) || p.accounts.length > PLAN_LIMITS.accounts) return { ok: false, reason: 'plan_accounts' };
    const accIds = new Set();
    for (const a of p.accounts) {
      if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, reason: 'plan_account_item' };
      if (typeof a.id !== 'string' || !a.id.trim() || a.id.length > PLAN_LIMITS.id || typeof a.name !== 'string' || !a.name.trim() || a.name.length > PLAN_LIMITS.name) return { ok: false, reason: 'plan_account_fields' };
      if (a.shared !== undefined && typeof a.shared !== 'boolean') return { ok: false, reason: 'plan_account_shared' };
      if (accIds.has(a.id)) return { ok: false, reason: 'plan_account_dup_id' };
      accIds.add(a.id);
    }
    if (!Array.isArray(p.items) || p.items.length > PLAN_LIMITS.items) return { ok: false, reason: 'plan_items' };
    const seenItems = new Set();
    const types = new Set(['spend', 'fixed', 'extra']);
    for (const it of p.items) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) return { ok: false, reason: 'plan_item_shape' };
      if (typeof it.key !== 'string' || !it.key.trim() || it.key.length > PLAN_LIMITS.key) return { ok: false, reason: 'plan_item_key' };
      if (typeof it.name !== 'string' || !it.name.trim() || it.name.length > PLAN_LIMITS.name) return { ok: false, reason: 'plan_item_name' };
      if (it.accId !== null && (typeof it.accId !== 'string' || !it.accId.trim() || it.accId.length > PLAN_LIMITS.id || !accIds.has(it.accId))) return { ok: false, reason: 'plan_item_accId' };
      if (typeof it.amount !== 'number' || !Number.isSafeInteger(it.amount) || it.amount < 0) return { ok: false, reason: 'plan_item_amount' };
      if (it.date !== null && it.date !== undefined && !isValidYmdSimple(it.date)) return { ok: false, reason: 'plan_item_date' };
      if (it.nextPay !== null && it.nextPay !== undefined && !isValidYmdSimple(it.nextPay)) return { ok: false, reason: 'plan_item_nextPay' };
      if (!isValidYmdSimple(it.period) || it.period.slice(8, 10) !== '20') return { ok: false, reason: 'plan_item_period' };
      if (!types.has(it.type)) return { ok: false, reason: 'plan_item_type' };
      if (typeof it.repeat !== 'boolean' || typeof it.off !== 'boolean' || typeof it.paid !== 'boolean') return { ok: false, reason: 'plan_item_flags' };
      const pair = it.key + '\0' + it.period;
      if (seenItems.has(pair)) return { ok: false, reason: 'plan_item_dup_key_period' };
      seenItems.add(pair);
    }
    if (p.income !== undefined) {
      if (!Array.isArray(p.income) || p.income.length > PLAN_LIMITS.income) return { ok: false, reason: 'plan_income' };
      const seenInc = new Set();
      for (const inc of p.income) {
        if (!inc || typeof inc !== 'object' || Array.isArray(inc)) return { ok: false, reason: 'plan_income_shape' };
        if (typeof inc.key !== 'string' || !inc.key.trim() || inc.key.length > PLAN_LIMITS.key) return { ok: false, reason: 'plan_income_key' };
        if (typeof inc.name !== 'string' || !inc.name.trim() || inc.name.length > PLAN_LIMITS.name) return { ok: false, reason: 'plan_income_name' };
        if (inc.accId !== null && (typeof inc.accId !== 'string' || !inc.accId.trim() || inc.accId.length > PLAN_LIMITS.id || !accIds.has(inc.accId))) return { ok: false, reason: 'plan_income_accId' };
        if (typeof inc.amount !== 'number' || !Number.isSafeInteger(inc.amount) || inc.amount < 0) return { ok: false, reason: 'plan_income_amount' };
        if (inc.date !== null && inc.date !== undefined && !isValidYmdSimple(inc.date)) return { ok: false, reason: 'plan_income_date' };
        if (!isValidYmdSimple(inc.period) || inc.period.slice(8, 10) !== '20') return { ok: false, reason: 'plan_income_period' };
        if (typeof inc.done !== 'boolean') return { ok: false, reason: 'plan_income_done' };
        const pair = inc.key + '\0' + inc.period;
        if (seenInc.has(pair)) return { ok: false, reason: 'plan_income_dup_key_period' };
        seenInc.add(pair);
      }
    }
    return { ok: true };
  }
  const L = FEED_LIMITS;
  const isStr = (v, max) => typeof v === 'string' && v.length <= max;
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const isNumOrNull = v => v === null || isNum(v);
  function validateFeed(f) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, reason: 'not_object' };
    if (f.schema !== FEED_SCHEMA) return { ok: false, reason: 'schema' };
    if (!/^[0-9a-f]{64}$/.test(String(f.feedId || ''))) return { ok: false, reason: 'feedId' };
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(String(f.asOf || ''))) return { ok: false, reason: 'asOf' };
    if (f.source !== undefined && (typeof f.source !== 'object' || f.source === null || !isStr(f.source.kind || '', L.sourceKind))) return { ok: false, reason: 'source' };
    if (f.tx !== null && f.tx !== undefined) {
      const tx = f.tx;
      if (typeof tx !== 'object' || !Array.isArray(tx.rows) || tx.rows.length > L.txRows) return { ok: false, reason: 'tx_rows' };
      if (!/^[0-9a-f]{64}$/.test(String(tx.hash || ''))) return { ok: false, reason: 'tx_hash' };
      if (tx.maxDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(tx.maxDate || ''))) return { ok: false, reason: 'tx_maxDate' };
      for (const r of tx.rows) {
        if (!Array.isArray(r) || r.length > L.txCols) return { ok: false, reason: 'tx_row' };
        for (const c of r) {
          if (!(c === null || isNum(c) || isStr(c, L.txCell))) return { ok: false, reason: 'tx_cell' };
        }
      }
    }
    for (const k of ['balances', 'invest', 'loans', 'debts']) {
      const arr = f[k];
      if (arr === undefined) continue;
      if (!Array.isArray(arr) || arr.length > L[k]) return { ok: false, reason: k };
      for (const it of arr) {
        if (!it || typeof it !== 'object' || !isStr(it.name, L.name)) return { ok: false, reason: k + '_item' };
        if (k === 'balances' && !isNum(it.amt)) return { ok: false, reason: 'balances_amt' };
        if (k === 'invest' && !(isNumOrNull(it.principal) && isNumOrNull(it.value) && isNumOrNull(it.rate))) return { ok: false, reason: 'invest_num' };
        if (k === 'loans' && !(isNumOrNull(it.principal) && isNumOrNull(it.balance))) return { ok: false, reason: 'loans_num' };
        if (k === 'debts' && !(it.amt === undefined || isNumOrNull(it.amt))) return { ok: false, reason: 'debts_num' };
      }
    }
    if (f.totals !== undefined) {
      if (!f.totals || typeof f.totals !== 'object') return { ok: false, reason: 'totals' };
      for (const v of Object.values(f.totals)) if (!isNumOrNull(v)) return { ok: false, reason: 'totals_num' };
    }
    // 39판: 알림 수집 칸(계약 문서 pc_notify/CONTRACT_PC_PHONE.md)
    const optNum = v => v === undefined || isNumOrNull(v);
    const optStr = (v, max) => v === undefined || isStr(v, max);
    if (f.balEst !== undefined) {
      if (!Array.isArray(f.balEst) || f.balEst.length > L.balEst) return { ok: false, reason: 'balEst' };
      for (const it of f.balEst) {
        if (!it || typeof it !== 'object' || !isStr(it.name, L.name) || !isNum(it.amt) || !optStr(it.at, L.at)) return { ok: false, reason: 'balEst_item' };
      }
    }
    if (f.holdings !== undefined && f.holdings !== null) {
      if (!Array.isArray(f.holdings) || f.holdings.length > L.holdings) return { ok: false, reason: 'holdings' };
      for (const it of f.holdings) {
        if (!it || typeof it !== 'object' || !isStr(it.name, L.name) || !optStr(it.code, L.code) || !optStr(it.broker, L.broker) || !optStr(it.note, L.note)) return { ok: false, reason: 'holdings_item' };
        if (!(optNum(it.qty) && optNum(it.avg) && optNum(it.price) && optNum(it.value) && optNum(it.delta) && optNum(it.deltaBuyAvg))) return { ok: false, reason: 'holdings_num' };
      }
    }
    if (f.review !== undefined) {
      if (!Array.isArray(f.review) || f.review.length > L.review) return { ok: false, reason: 'review' };
      for (const it of f.review) {
        if (!it || typeof it !== 'object' || !isStr(it.at, L.at) || !isStr(it.inst, L.inst) || !isStr(it.why, L.why)) return { ok: false, reason: 'review_item' };
      }
    }
    if (f.balancesAt !== undefined && f.balancesAt !== null) {
      if (!isStr(f.balancesAt, L.at) || !/^\d{4}-\d{2}-\d{2}/.test(f.balancesAt)) return { ok: false, reason: 'balancesAt' };
    }
    if (f.notify !== undefined && (!f.notify || typeof f.notify !== 'object' || Array.isArray(f.notify))) return { ok: false, reason: 'notify' };
    // 예산 자료 `plan` 칸(PLAN_CONTRACT): 틀리면 자료 전체가 아니라 plan 칸만 버리고 이유를 남긴다
    let planDropped = false;
    let planDropReason = '';
    let planAccCount = null;
    if (f.plan !== undefined) {
      const pv = validatePlan(f.plan);
      if (!pv.ok) {
        planDropped = true;
        planDropReason = pv.reason;
      } else if (Array.isArray(f.plan.accounts)) {
        planAccCount = f.plan.accounts.length;
      }
    }
    // 거래 분류 `tx.cls` 칸(PLAN_CONTRACT): 틀리면 자료 전체가 아니라 cls 칸만 버리고 이유를 남긴다
    let clsDropped = false;
    let clsDropReason = '';
    if (f.tx && f.tx.cls !== undefined) {
      const cv = validateTxCls(f.tx.rows, f.tx.cls, planAccCount);
      if (!cv.ok) {
        clsDropped = true;
        clsDropReason = cv.reason;
      }
    }
    const res = { ok: true };
    if (planDropped) { res.planDropped = true; res.planDropReason = planDropReason; }
    if (clsDropped) { res.clsDropped = true; res.clsDropReason = clsDropReason; }
    return res;
  }

  // ── 뱅샐 '재무현황' 통장 이름 → 앱 통장 칸(accIdx) 짝짓기
  // 1순위: 이름(기호·공백 제외)이 앱 통장 이름과 같을 때. 2순위: 통장 규칙식에 딱 하나만 맞을 때. 그 밖에는 짝짓지 않는다.
  function normName(s) {
    return String(s || '').replace(/[^0-9A-Za-z가-힣]/g, '').toUpperCase();
  }
  function mapBalancesToAcc(balances, targets, feedMeta) {
    const list = Array.isArray(balances) ? balances : [];
    const tg = Array.isArray(targets) ? targets : [];
    const fm = (feedMeta && typeof feedMeta === 'object') ? feedMeta : null;
    const used = new Set();
    const out = [];
    const ambiguous = [];
    const exactOwner = new Map();
    tg.forEach(t => exactOwner.set(normName(t.label), t));
    for (const t of tg) {
      if (!(Number.isInteger(t.accIdx) && t.accIdx >= 0)) continue;
      const exact = list.filter(b => normName(b.name) === normName(t.label));
      let pick = null;
      if (exact.length === 1) pick = exact[0];
      else if (exact.length === 0) {
        const cand = list.filter(b => {
          const owner = exactOwner.get(normName(b.name));
          if (owner && owner !== t) return false;
          return t.re && t.re.test(String(b.name || ''));
        });
        if (cand.length === 1) pick = cand[0];
        else if (cand.length > 1) ambiguous.push({ accIdx: t.accIdx, names: cand.map(c => c.name) });
      } else {
        ambiguous.push({ accIdx: t.accIdx, names: exact.map(c => c.name) });
      }
      if (pick && !used.has(pick) && isNum(pick.amt)) {
        used.add(pick);
        const src = typeof pick.src === 'string' ? pick.src : '';
        const at = src === 'notify'
          ? (typeof pick.asOf === 'string' && pick.asOf ? pick.asOf : (fm && typeof fm.asOf === 'string' ? fm.asOf : ''))
          : (fm && typeof fm.balancesAt === 'string' ? fm.balancesAt : '');
        const entry = { accIdx: t.accIdx, value: Math.round(pick.amt), name: String(pick.name) };
        if (src) entry.src = src;
        if (at) entry.at = at;
        out.push(entry);
      }
    }
    return { fills: out, ambiguous };
  }

  // ── 폰 키 보관: 저장소 쓰기는 storage.js(HBStorage.feedKey*) 한 곳에서만 (꺼낼 수 없는 CryptoKey)
  const S = () => {
    const s = root && root.HBStorage;
    if (!s || typeof s.feedKeyGet !== 'function') throw new Error('저장소 모듈이 없어요');
    return s;
  };
  const idbGet = k => S().feedKeyGet(k);
  const idbPut = (k, v) => S().feedKeyPut(k, v);
  const idbDel = k => S().feedKeyDel(k);

  async function saveKeyFromText(text) {
    const p = await parseKeyText(text);
    if (!p.ok) return { ok: false, reason: p.reason };
    const key = await importRawKey(p.raw, false);
    p.raw.fill(0);
    await idbPut('feedKey', { key, kid: p.kid, savedAt: new Date().toISOString() });
    return { ok: true, kidShort: p.kid.slice(0, 4) };
  }
  async function loadKey() {
    try {
      const rec = await idbGet('feedKey');
      if (rec && rec.key && typeof rec.kid === 'string') return { ok: true, key: rec.key, kid: rec.kid };
      return { ok: false, reason: 'no_key' };
    } catch (_) {
      return { ok: false, reason: 'key_read_failed' };
    }
  }
  async function forgetKey() { await idbDel('feedKey'); }

  // ── Drive 받기 (선택: 설정에 OAuth 웹 클라이언트 ID가 있을 때만)
  function getConfig() {
    const c = (root && root.HB_FEED_CONFIG && typeof root.HB_FEED_CONFIG === 'object') ? root.HB_FEED_CONFIG : {};
    return {
      driveClientId: typeof c.driveClientId === 'string' ? c.driveClientId.trim() : '',
      autoSilentAuth: c.autoSilentAuth !== false,
      pushVapidPublicKey: typeof c.pushVapidPublicKey === 'string' ? c.pushVapidPublicKey.trim() : ''
    };
  }
  const hs = () => (root && root.HBStorage) || null;
  function ssGet(k) { const s = hs(); return s ? s.feedSessionGet(k) : null; }
  function ssSet(k, v) { const s = hs(); if (s) s.feedSessionSet(k, v); }
  function ssDel(k) { const s = hs(); if (s) s.feedSessionDel(k); }
  function lsGet(k) { const s = hs(); return s ? s.feedLocalGet(k) : null; }
  function lsSet(k, v) { const s = hs(); if (s) s.feedLocalSet(k, v); }

  // 페이지가 시작될 때 가장 먼저 부른다: 구글 로그인에서 돌아온 #access_token을 화면 길찾기(#v=)보다 먼저 거둬 주소창에서 지운다.
  function captureOAuthReturn() {
    if (typeof location === 'undefined') return { got: false };
    const h = String(location.hash || '');
    if (!/(^#|&)(access_token|error)=/.test(h)) return { got: false };
    const q = new URLSearchParams(h.slice(1));
    const expectState = ssGet(OAUTH_STATE_SS_KEY);
    ssDel(OAUTH_STATE_SS_KEY);
    let back = '';
    try { back = JSON.parse(decodeURIComponent(q.get('state') || '')).back || ''; } catch (_) {}
    try { history.replaceState(null, '', location.pathname + location.search + (back && /^#[A-Za-z0-9=&_.-]*$/.test(back) ? back : '')); } catch (_) {}
    let st = '';
    try { st = JSON.parse(decodeURIComponent(q.get('state') || '')).n || ''; } catch (_) {}
    if (!expectState || st !== expectState) return { got: true, ok: false, reason: 'state_mismatch' };
    if (q.get('error')) return { got: true, ok: false, reason: 'auth_' + q.get('error') };
    const tok = q.get('access_token') || '';
    const exp = Number(q.get('expires_in') || 0);
    if (!tok) return { got: true, ok: false, reason: 'no_token' };
    ssSet(TOKEN_SS_KEY, JSON.stringify({ t: tok, until: Date.now() + Math.max(0, exp - 60) * 1000 }));
    return { got: true, ok: true };
  }
  function getDriveToken() {
    try {
      const rec = JSON.parse(ssGet(TOKEN_SS_KEY) || 'null');
      if (rec && typeof rec.t === 'string' && rec.until > Date.now()) return rec.t;
    } catch (_) {}
    return '';
  }
  // Google Cloud에 등록한 리디렉션 주소는 폴더 주소(…/hb-money/) 하나뿐(38판). index.html로 열었어도 같은 주소로 보낸다.
  function driveRedirectUri() {
    return location.origin + String(location.pathname || '/').replace(/index\.html$/, '');
  }
  function startDriveAuth(silent) {
    const cfg = getConfig();
    if (!cfg.driveClientId) return false;
    const n = bytesToB64url(globalThis.crypto.getRandomValues(new Uint8Array(16)));
    ssSet(OAUTH_STATE_SS_KEY, n);
    if (silent) lsSet(SILENT_TRY_LS_KEY, String(Date.now()));
    const back = /^#[A-Za-z0-9=&_.-]*$/.test(location.hash || '') ? (location.hash || '') : '';
    const p = new URLSearchParams({
      client_id: cfg.driveClientId,
      redirect_uri: driveRedirectUri(),
      response_type: 'token',
      scope: DRIVE_SCOPE,
      include_granted_scopes: 'true',
      state: encodeURIComponent(JSON.stringify({ n, back })),
      prompt: silent ? 'none' : 'consent'
    });
    location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p.toString());
    return true;
  }
  function canTrySilentAuth() {
    const cfg = getConfig();
    if (!cfg.driveClientId || !cfg.autoSilentAuth) return false;
    const last = Number(lsGet(SILENT_TRY_LS_KEY) || 0);
    return !(last && Date.now() - last < 30 * 60 * 1000);
  }
  async function fetchLatestEnvelope(token, knownModified) {
    const q = encodeURIComponent(`name='${FEED_FILE_NAME}' and trashed=false`);
    const listUrl = `https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=modifiedTime%20desc&pageSize=1&fields=files(id%2CmodifiedTime%2Csize)&spaces=drive`;
    const hdr = { Authorization: 'Bearer ' + token };
    const r = await fetch(listUrl, { headers: hdr, referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (r.status === 401 || r.status === 403) { ssDel(TOKEN_SS_KEY); return { ok: false, reason: 'auth' }; }
    if (!r.ok) return { ok: false, reason: 'list_http_' + r.status };
    const j = await r.json();
    const f = j && Array.isArray(j.files) ? j.files[0] : null;
    if (!f || !f.id) return { ok: false, reason: 'not_found' };
    if (knownModified && f.modifiedTime === knownModified) return { ok: true, unchanged: true, modifiedTime: f.modifiedTime };
    if (Number(f.size || 0) > MAX_ENVELOPE_CHARS) return { ok: false, reason: 'too_large' };
    const d = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`, { headers: hdr, referrerPolicy: 'no-referrer', cache: 'no-store' });
    if (!d.ok) return { ok: false, reason: 'get_http_' + d.status };
    return { ok: true, text: await d.text(), modifiedTime: f.modifiedTime };
  }

  // ── 명령 통로 자리(폰 → PC 직접) · 37판은 형식과 서명 확인만, 실제 전송·매매 연결 없음
  // 형식: {"hbcmd":1,"cmd":"pause"|"resume"|"approve","ref":"<승인 대상 id>","n":<1씩 느는 번호>,"at":"ISO","sig":"<HMAC-SHA256 b64url>"}
  const CMD_ALLOWED = ['pause', 'resume', 'approve'];
  function cmdCanonical(c) {
    return JSON.stringify({ hbcmd: 1, cmd: c.cmd, ref: c.ref || '', n: c.n, at: c.at });
  }
  async function signCommand(rawCmdKey, c) {
    if (!CMD_ALLOWED.includes(c.cmd)) throw new Error('허용되지 않은 명령');
    const k = await subtle().importKey('raw', rawCmdKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = new Uint8Array(await subtle().sign('HMAC', k, enc.encode(cmdCanonical(c))));
    return Object.assign({ hbcmd: 1 }, { cmd: c.cmd, ref: c.ref || '', n: c.n, at: c.at, sig: bytesToB64url(sig) });
  }

  // ── 웹 푸시 구독 도우미 (BUILD 42 · 후보 A: PWA Push API + VAPID, 구독 식별자 로그·화면 출력 금지)
  const ALLOWED_PUSH_HOSTS = new Set([
    'fcm.googleapis.com',
    'android.googleapis.com',
    'updates.push.services.mozilla.com',
    'web.push.apple.com'
  ]);
  const ALLOWED_PUSH_HOST_SUFFIXES = [
    '.push.services.mozilla.com',
    '.notify.windows.com',
    '.push.apple.com'
  ];
  const STRICT_PUSH_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

  function isAllowedPushEndpoint(endpoint) {
    const s = String(endpoint || '').trim();
    if (!s || s.length > 2048 || /[\s\\\x00-\x1f]/.test(s)) return false;
    let u;
    try { u = new URL(s); } catch (_) { return false; }
    if (u.protocol !== 'https:' || u.username || u.password || u.hash) return false;
    if (u.port && u.port !== '443') return false;
    const h = String(u.hostname || '').toLowerCase();
    if (!h || h.endsWith('.') || !STRICT_PUSH_HOST_RE.test(h)) return false;
    if (ALLOWED_PUSH_HOSTS.has(h)) return true;
    return ALLOWED_PUSH_HOST_SUFFIXES.some(suf => h.endsWith(suf) && h.length > suf.length);
  }
  function vapidKeyToUint8Array(pubB64u) {
    const s = String(pubB64u || '').trim();
    if (!s || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) return null;
    try {
      const raw = b64urlToBytes(s);
      if (raw.length !== 65 || raw[0] !== 0x04) return null;
      return raw;
    } catch (_) {
      return null;
    }
  }
  function isValidVapidPublicKey(pubB64u) {
    return vapidKeyToUint8Array(pubB64u) !== null;
  }
  function extractPushSubscription(sub) {
    if (!sub) return null;
    const j = typeof sub.toJSON === 'function' ? sub.toJSON() : sub;
    if (!j || typeof j !== 'object') return null;
    const endpoint = typeof j.endpoint === 'string' ? j.endpoint.trim() : '';
    const keys = (j.keys && typeof j.keys === 'object') ? j.keys : null;
    const p256dh = keys && typeof keys.p256dh === 'string' ? keys.p256dh.trim() : '';
    const auth = keys && typeof keys.auth === 'string' ? keys.auth.trim() : '';
    if (!isAllowedPushEndpoint(endpoint) || !p256dh || !auth) return null;
    let pBytes, aBytes;
    try {
      pBytes = b64urlToBytes(p256dh);
      aBytes = b64urlToBytes(auth);
    } catch (_) {
      return null;
    }
    if (pBytes.length !== 65 || pBytes[0] !== 0x04 || aBytes.length !== 16) return null;
    return { v: 1, endpoint, keys: { p256dh, auth } };
  }
  async function getPushStatus() {
    const supported = typeof window !== 'undefined' &&
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      typeof Notification !== 'undefined';
    if (!supported) return { supported: false, permission: 'unsupported', subscribed: false };
    const permission = Notification.permission || 'default';
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (!reg || !reg.pushManager) return { supported: true, permission, subscribed: false };
      const sub = await reg.pushManager.getSubscription();
      return { supported: true, permission, subscribed: Boolean(sub) };
    } catch (_) {
      return { supported: true, permission, subscribed: false };
    }
  }
  async function subscribeWebPush(vapidPubB64u) {
    const st = await getPushStatus();
    if (!st.supported) return { ok: false, reason: 'unsupported' };
    const appServerKey = vapidKeyToUint8Array(vapidPubB64u);
    if (!appServerKey) return { ok: false, reason: 'no_vapid_key' };
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm !== 'granted') return { ok: false, reason: 'permission_' + String(perm || 'denied') };
    const reg = await navigator.serviceWorker.ready;
    if (!reg || !reg.pushManager) return { ok: false, reason: 'no_push_manager' };
    let sub = await reg.pushManager.getSubscription();
    let reused = false;
    if (sub) {
      const curKey = sub.options && sub.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null;
      const sameKey = curKey && curKey.length === appServerKey.length && curKey.every((b, i) => b === appServerKey[i]);
      if (sameKey) reused = true;
      else {
        try { await sub.unsubscribe(); } catch (_) {}
        sub = null;
      }
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appServerKey });
    }
    const clean = extractPushSubscription(sub);
    if (!clean) return { ok: false, reason: 'invalid_subscription' };
    return { ok: true, subscription: clean, reused };
  }
  async function unsubscribeWebPush() {
    const st = await getPushStatus();
    if (!st.supported) return { ok: false, reason: 'unsupported' };
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg || !reg.pushManager) return { ok: true, unsubscribed: false };
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return { ok: true, unsubscribed: false };
    const ok = await sub.unsubscribe();
    return { ok: Boolean(ok), unsubscribed: Boolean(ok) };
  }

  const HBFeed = {
    FEED_SCHEMA,
    FEED_FILE_NAME,
    CMD_ALLOWED,
    seal,
    open,
    parseEnvelope,
    validateFeed,
    validatePlan,
    validateTxCls,
    FEED_LIMITS,
    PLAN_LIMITS,
    CLS_LIMITS,
    parseKeyText,
    makeKeyText,
    keyIdOf,
    mapBalancesToAcc,
    normName,
    saveKeyFromText,
    loadKey,
    forgetKey,
    getConfig,
    captureOAuthReturn,
    driveRedirectUri,
    getDriveToken,
    startDriveAuth,
    canTrySilentAuth,
    fetchLatestEnvelope,
    signCommand,
    cmdCanonical,
    vapidKeyToUint8Array,
    isValidVapidPublicKey,
    isAllowedPushEndpoint,
    extractPushSubscription,
    getPushStatus,
    subscribeWebPush,
    unsubscribeWebPush,
    _b64: { bytesToB64, b64ToBytes, bytesToB64url, b64urlToBytes }
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = HBFeed;
  root.HBFeed = HBFeed;
  // 브라우저에서는 불러오자마자 OAuth 복귀 주소를 거둔다(화면 길찾기보다 먼저)
  if (typeof window !== 'undefined' && typeof location !== 'undefined') {
    try { HBFeed._oauthReturn = captureOAuthReturn(); } catch (_) { HBFeed._oauthReturn = { got: false }; }
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
