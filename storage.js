// HB뱅크 저장소 계층 (BUILD 36 · Phase 1)
// - IDB v2 단일 readwrite 트랜잭션(root_v2) + tx.oncomplete 확정
// - 구형 v1(kv + localStorage) 원자적·멱등 이전(원본 보존, 실패/부재 구분, 모호한 충돌 시 읽기 전용 정지)
// - 구판(BUILD 35) / 신판 혼합 버전 차단(Web Locks + BroadcastChannel 프로브 + 구판 인계 거부 + onblocked/onversionchange)
// - 해제 대기 기록(pending_unconfirm)의 세대/작업 ID 기반 원자적 관리 및 비동기 실패/읽기 실패 fail-closed
// 절대 규칙: 돈 숫자·개인 실자료·비밀값은 코드/로그에 넣지 않는다.
(function (global) {
  'use strict';

  const DB_NAME = 'hb_money_db';
  const DB_VERSION = 2;
  const STORE_LEGACY_KV = 'kv';
  const STORE_ROOT = 'root_v2';
  const STORE_AUX = 'aux_v2';
  const ROOT_KEY = 'root';
  const LS_PREFIX = 'hb_money_kv:';
  const WRITER_LOCK_NAME = 'hb_money_writer';
  const STORAGE_LOCK_NAME = 'hb_money_storage_v1';
  const SYNC_CHANNEL_NAME = 'hb_money_sync_v1';
  const PENDING_AUX_KEY = 'pending_unconfirm';

  // 구형 Cache(hb_money_pending_v1): 쓰기 경로 제거 · 부팅 1회 읽기/IDB 이전 후 삭제 전용
  const LEGACY_PENDING_CACHE_NAME = 'hb_money_pending_v1';
  const LEGACY_PENDING_CACHE_KEY_V1 = '/_hb_money_pending_unconfirm';
  const LEGACY_PENDING_CACHE_KEY_V2 = '/_hb_money_pending_unconfirm_v2';
  const LEGACY_PENDING_CACHE_ITEM_PREFIX = '/_hb_money_pending_v2/';
  // 같은 창 빠른 읽기용 거울(원본 판단은 IDB aux_v2)
  const SESSION_PENDING_KEY_V1 = 'hb_money_pending_unconfirm_v1';
  const SESSION_PENDING_KEY_V2 = 'hb_money_pending_unconfirm_v2';
  const LEGACY_WRITER_LEASE_KEY = 'hb_money_writer_lease_v1';
  const LEGACY_WRITER_LEASE_TTL_MS = 5000;
  const AUX_DELETED_FLAG = '__hbAuxDeleted';

  const AUX_KEYS = ['capture_history', 'love_photo', 'shared_capture'];
  const SCHEMA_VER = 2;

  // 단계별 제한 시간 (느린 휴대폰 콜드 열기·플래시 저장 여유 + 인계 12000ms 상한 이내 확정)
  // IDB 열기+트랜잭션은 작업 전체 공통 마감(deadlineAt)을 공유하며, 마감 시 tx.abort() 후 확정 이벤트까지 잠금을 유지한다.
  const TIMEOUTS = {
    storageLockMs: 4000,
    pendingIoMs: 2500,
    idbOpenMs: 5000,
    idbReadMs: 5000,
    idbWriteMs: 6000,
    idbTxMs: 6000,
    dbProbeMs: 3000
  };

  function cloneJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_) { return v; }
  }

  function normCode(raw) {
    if (typeof raw !== 'string') return '';
    if (global.HBQuotes && typeof global.HBQuotes.normalizeConfirmedCode === 'function') {
      return global.HBQuotes.normalizeConfirmedCode(raw) || '';
    }
    const s = raw.trim().toUpperCase();
    if (/^\d{6}$/.test(s)) return s;
    if (/^[A-Z]{1,6}(\.[A-Z]{1,2})?$/.test(s)) return s;
    return '';
  }

  function normCodeList(arr) {
    if (!Array.isArray(arr)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of arr) {
      const c = normCode(raw);
      if (c && !seen.has(c)) {
        seen.add(c);
        out.push(c);
      }
    }
    return out;
  }

  function isSeqRecord(raw) {
    return Boolean(
      raw && typeof raw === 'object' && !Array.isArray(raw) &&
      Number.isInteger(raw.seq) && raw.seq >= 0 &&
      Object.prototype.hasOwnProperty.call(raw, 'data')
    );
  }

  function unwrapLegacyRecord(raw) {
    if (raw === null || raw === undefined) return null;
    if (isSeqRecord(raw)) {
      return {
        seq: raw.seq,
        savedAt: typeof raw.savedAt === 'string' ? raw.savedAt : '',
        data: raw.data,
        wrapped: true
      };
    }
    return {
      seq: 0,
      savedAt: (raw && typeof raw === 'object' && typeof raw.savedAt === 'string') ? raw.savedAt : '',
      data: raw,
      wrapped: false
    };
  }

  function classifyError(err) {
    const name = err && typeof err.name === 'string' ? err.name : '';
    const msg = err && typeof err.message === 'string' ? err.message : String(err || '');
    if (msg === 'LOCK_REJECTED' || msg === 'LOCK_TIMEOUT' || msg === 'LOCK_UNAVAILABLE' || msg === 'LOCK_ERROR') return msg;
    if (msg === 'IDB_TIMEOUT' || msg === 'PENDING_IO_TIMEOUT' || msg === 'PENDING_READ_TIMEOUT') return msg;
    if (name === 'QuotaExceededError' || /quota/i.test(msg)) return 'QUOTA_EXCEEDED';
    if (name === 'AbortError' || msg === 'idb-abort') return 'ABORTED';
    if (name === 'VersionError') return 'VERSION_ERROR';
    if (name === 'SecurityError' || name === 'InvalidStateError') return 'PERMISSION_DENIED';
    if (msg === 'no-idb') return 'IDB_UNSUPPORTED';
    if (msg === 'UPGRADE_BLOCKED') return 'UPGRADE_BLOCKED';
    if (msg === 'STALE_REV') return 'STALE_REV';
    return 'IDB_ERROR';
  }

  function makeCodedError(err, code) {
    const resolvedCode = (typeof code === 'string' && code) ? code : classifyError(err);
    const msg = (err && typeof err.message === 'string' && err.message) ? err.message : resolvedCode;
    const wrapped = new Error(msg);
    wrapped.code = resolvedCode;
    if (err && typeof err.name === 'string' && err.name) wrapped.originalName = err.name;
    wrapped.cause = err;
    return wrapped;
  }

  function extractErrorCode(err) {
    if (err && typeof err.code === 'string' && err.code) return err.code;
    return classifyError(err);
  }

  function resolveDeadline(opts, defaultMs) {
    if (opts && Number.isFinite(opts.deadlineAt)) {
      return Number(opts.deadlineAt);
    }
    const ms = (opts && Number(opts.timeoutMs) > 0)
      ? Number(opts.timeoutMs)
      : ((opts && Number(opts.txTimeoutMs) > 0) ? Number(opts.txTimeoutMs) : defaultMs);
    const budget = (Number(ms) > 0) ? Number(ms) : defaultMs;
    return Date.now() + budget;
  }

  function isSignalOrDeadlineExpired(deadlineAt, signal) {
    if (signal && signal.aborted) return true;
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) return true;
    return false;
  }

  function linkAbortSignal(extSignal) {
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (!ac || !extSignal) return { ac, unlink: () => {} };
    if (extSignal.aborted) {
      try { ac.abort(); } catch (_) {}
      return { ac, unlink: () => {} };
    }
    const onExtAbort = () => {
      try { ac.abort(); } catch (_) {}
    };
    try { extSignal.addEventListener('abort', onExtAbort, { once: true }); } catch (_) {}
    return {
      ac,
      unlink: () => {
        try { extSignal.removeEventListener('abort', onExtAbort); } catch (_) {}
      }
    };
  }

  // 안전 격하 잠금 실행기: 잠금 획득이 거부·예외·시간초과되면 절대로 잠금 없이 fn()을 실행하지 않는다.
  // 잠금을 획득한 뒤에는 시간 초과로 잠금을 조기 반납하지 않는다(취소는 fn 내부 공통 마감/tx.abort로 전달).
  function withNamedLock(lockName, fn, opts) {
    const extSignal = opts && opts.signal ? opts.signal : null;
    const deadlineAt = (opts && Number.isFinite(opts.deadlineAt))
      ? Number(opts.deadlineAt)
      : (Date.now() + ((opts && Number(opts.timeoutMs) > 0) ? Number(opts.timeoutMs) : TIMEOUTS.storageLockMs));
    if (typeof navigator === 'undefined' || !navigator.locks || typeof navigator.locks.request !== 'function') {
      return Promise.reject(makeCodedError(new Error('LOCK_UNAVAILABLE'), 'LOCK_UNAVAILABLE'));
    }
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0 || (extSignal && extSignal.aborted)) {
      return Promise.reject(makeCodedError(new Error('LOCK_TIMEOUT'), 'LOCK_TIMEOUT'));
    }
    const { ac, unlink } = linkAbortSignal(extSignal);
    let ran = false;
    let timedOut = false;
    let timer = null;

    const cleanupWait = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      unlink();
    };

    return new Promise((resolve, reject) => {
      const abortWait = () => {
        if (ran || timedOut) return;
        timedOut = true;
        cleanupWait();
        if (ac) {
          try { ac.abort(); } catch (_) {}
        }
        reject(makeCodedError(new Error('LOCK_TIMEOUT'), 'LOCK_TIMEOUT'));
      };

      if (extSignal) {
        try { extSignal.addEventListener('abort', abortWait, { once: true }); } catch (_) {}
      }
      timer = setTimeout(abortWait, remainingMs);

      const runCb = async () => {
        // 시간 초과 뒤 늦게 잠금이 부여돼도 콜백 본문을 실행하지 않고 즉시 반납한다.
        if (timedOut || (extSignal && extSignal.aborted)) return;
        cleanupWait();
        if (extSignal) {
          try { extSignal.removeEventListener('abort', abortWait); } catch (_) {}
        }
        ran = true;
        return await fn();
      };

      try {
        const reqOpts = ac ? { signal: ac.signal } : {};
        const reqP = navigator.locks.request(lockName, reqOpts, runCb);
        Promise.resolve(reqP).then(
          val => {
            cleanupWait();
            if (extSignal) {
              try { extSignal.removeEventListener('abort', abortWait); } catch (_) {}
            }
            if (!timedOut) resolve(val);
          },
          err => {
            cleanupWait();
            if (extSignal) {
              try { extSignal.removeEventListener('abort', abortWait); } catch (_) {}
            }
            if (timedOut) return;
            if (ran) {
              reject(err);
              return;
            }
            const name = err && typeof err.name === 'string' ? err.name : '';
            const code = name === 'AbortError'
              ? 'LOCK_TIMEOUT'
              : (name === 'NotSupportedError'
                  ? 'LOCK_UNAVAILABLE'
                  : (name === 'SecurityError' ? 'LOCK_REJECTED' : 'LOCK_ERROR'));
            reject(makeCodedError(err, code));
          }
        );
      } catch (syncErr) {
        cleanupWait();
        if (extSignal) {
          try { extSignal.removeEventListener('abort', abortWait); } catch (_) {}
        }
        if (!timedOut) {
          const name = syncErr && typeof syncErr.name === 'string' ? syncErr.name : '';
          const code = name === 'NotSupportedError'
            ? 'LOCK_UNAVAILABLE'
            : (name === 'SecurityError' ? 'LOCK_REJECTED' : 'LOCK_ERROR');
          reject(makeCodedError(syncErr, code));
        }
      }
    });
  }

  function withStorageLock(fn, opts) {
    return withNamedLock(STORAGE_LOCK_NAME, fn, opts);
  }

  // ── 1. 실행 환경 검사 및 안전한 격하(Fail-Closed) 판정 ──
  function checkEnvironment() {
    const hasWindow = typeof global !== 'undefined';
    const loc = hasWindow && global.location ? global.location : null;
    const isSecureContext = hasWindow && typeof global.isSecureContext === 'boolean'
      ? global.isSecureContext
      : Boolean(loc && (loc.protocol === 'https:' || loc.hostname === 'localhost' || loc.hostname === '127.0.0.1'));
    const hasIndexedDB = typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
    const hasWebLocks = typeof navigator !== 'undefined' && Boolean(navigator.locks && typeof navigator.locks.request === 'function');
    const hasBroadcastChannel = typeof BroadcastChannel !== 'undefined';
    const hasCaches = typeof caches !== 'undefined' && caches !== null && typeof caches.open === 'function';
    let hasLocalStorage = false;
    try {
      hasLocalStorage = typeof localStorage !== 'undefined' && typeof localStorage.getItem === 'function';
    } catch (_) {
      hasLocalStorage = false;
    }
    let hasSessionStorage = false;
    try {
      hasSessionStorage = typeof sessionStorage !== 'undefined' && typeof sessionStorage.getItem === 'function';
    } catch (_) {
      hasSessionStorage = false;
    }

    let safetyMode = 'normal';
    let warning = '';
    if (!isSecureContext) {
      safetyMode = 'insecure_context';
      warning = '보안 연결(HTTPS/localhost)이 아니어서 다중 창 동기화와 잠금이 제한됩니다.';
    } else if (!hasIndexedDB) {
      safetyMode = 'readonly_no_idb';
      warning = 'IndexedDB를 지원하지 않는 환경이라 안전을 위해 읽기 전용으로 동작합니다.';
    } else if (!hasWebLocks) {
      safetyMode = 'readonly_no_weblocks';
      warning = 'Web Locks를 지원하지 않는 환경이라 다중 창 충돌 방지를 위해 읽기 전용 안전 모드로 동작합니다.';
    }

    return {
      isSecureContext,
      hasIndexedDB,
      hasWebLocks,
      hasBroadcastChannel,
      hasCaches,
      hasLocalStorage,
      hasSessionStorage,
      safetyMode,
      canWriteSafely: safetyMode === 'normal',
      warning
    };
  }

  // ── 2. 혼합 버전(구판 BUILD 35 ↔ 신판 v2) 감지·차단 상태 ──
  const _mixedState = {
    blocked: false,
    reason: '',
    versionChanged: false,
    isLocalWriter: false,
    listeners: new Set(),
    probeChannel: null,
    tabId: 'hbv2_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)
  };

  function setLocalWriterActive(active) {
    _mixedState.isLocalWriter = Boolean(active);
  }

  function emitMixedEvent(ev) {
    for (const fn of Array.from(_mixedState.listeners)) {
      try { fn(ev); } catch (_) {}
    }
  }

  function ensureProbeChannel() {
    if (_mixedState.probeChannel || typeof BroadcastChannel === 'undefined') return _mixedState.probeChannel;
    try {
      const ch = new BroadcastChannel(SYNC_CHANNEL_NAME);
      ch.addEventListener('message', ev => {
        const msg = ev && ev.data;
        if (!msg || typeof msg !== 'object' || msg.tabId === _mixedState.tabId) return;
        if (msg.type === 'hb_version_probe') {
          // 실제로 Web Lock writer를 보유한 정상 신판 탭만 pong 응답 (blocked/readonly 탭이 구판 writer를 가리지 않도록)
          if (_mixedState.isLocalWriter && !_mixedState.blocked) {
            try {
              ch.postMessage({
                type: 'hb_version_pong',
                tabId: _mixedState.tabId,
                probeId: msg.probeId || '',
                schemaVer: SCHEMA_VER,
                isWriter: true
              });
            } catch (_) {}
          }
        } else if (msg.type === 'schema_upgrade_required' && Number(msg.targetSchema) > SCHEMA_VER) {
          _mixedState.versionChanged = true;
          _mixedState.blocked = true;
          _mixedState.reason = 'newer_schema_detected';
          emitMixedEvent({ type: 'newer_schema_detected', targetSchema: msg.targetSchema });
        }
      });
      if (typeof ch.unref === 'function') ch.unref();
      _mixedState.probeChannel = ch;
    } catch (_) {}
    return _mixedState.probeChannel;
  }

  function isLegacyHandoffRequest(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type !== 'writer_handoff_request') return false;
    return !(Number.isInteger(msg.schemaVer) && msg.schemaVer >= SCHEMA_VER);
  }

  async function getCurrentDbVersion() {
    if (typeof indexedDB === 'undefined' || !indexedDB) return { ok: false, version: 0, errorCode: 'IDB_UNSUPPORTED' };
    try {
      if (typeof indexedDB.databases === 'function') {
        const list = await indexedDB.databases();
        if (Array.isArray(list)) {
          const hit = list.find(d => d && d.name === DB_NAME);
          if (!hit) return { ok: true, exists: false, version: 0 };
          return { ok: true, exists: true, version: Number(hit.version) || 0 };
        }
      }
    } catch (_) {}
    return new Promise(resolve => {
      let settled = false;
      const done = val => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        done({ ok: false, exists: false, version: 0, errorCode: 'IDB_TIMEOUT' });
      }, TIMEOUTS.dbProbeMs);
      try {
        const req = indexedDB.open(DB_NAME);
        let createdFresh = false;
        req.onupgradeneeded = () => {
          createdFresh = true;
          // 기존 DB가 없어서 새로 열리는 경우: v1 빈 생성을 막기 위해 abort
          try { req.transaction.abort(); } catch (_) {}
        };
        req.onsuccess = () => {
          const db = req.result;
          const ver = Number(db.version) || 0;
          try { db.close(); } catch (_) {}
          done({ ok: true, exists: !createdFresh && ver > 0, version: ver });
        };
        req.onerror = () => {
          if (createdFresh) {
            done({ ok: true, exists: false, version: 0 });
            return;
          }
          done({ ok: false, exists: false, version: 0, errorCode: classifyError(req.error) });
        };
      } catch (e) {
        done({ ok: false, exists: false, version: 0, errorCode: classifyError(e) });
      }
    });
  }

  async function isWriterLockHeldByOtherTab() {
    if (typeof navigator === 'undefined' || !navigator.locks) return { supported: false, held: false };
    try {
      if (typeof navigator.locks.query === 'function') {
        const state = await navigator.locks.query();
        const held = Array.isArray(state && state.held) && state.held.some(l => l && l.name === WRITER_LOCK_NAME);
        return { supported: true, held };
      }
    } catch (_) {}
    return new Promise(resolve => {
      try {
        navigator.locks.request(WRITER_LOCK_NAME, { ifAvailable: true }, lock => {
          resolve({ supported: true, held: !lock });
        }).catch(() => resolve({ supported: false, held: false }));
      } catch (_) {
        resolve({ supported: false, held: false });
      }
    });
  }

  function hasFreshLegacyLsLease() {
    try {
      if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return false;
      const raw = localStorage.getItem(LEGACY_WRITER_LEASE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      return Boolean(parsed && typeof parsed.owner === 'string' && typeof parsed.ts === 'number' && (Date.now() - parsed.ts) < LEGACY_WRITER_LEASE_TTL_MS);
    } catch (_) {
      return false;
    }
  }

  async function probeActiveLegacyWriter(opts) {
    const timeoutMs = (opts && Number(opts.timeoutMs) > 0) ? Number(opts.timeoutMs) : 140;
    const verInfo = await getCurrentDbVersion();
    if (!verInfo.ok) {
      return { ok: false, blocked: false, dbVersion: 0, errorCode: verInfo.errorCode };
    }
    if (verInfo.version >= DB_VERSION) {
      return { ok: true, blocked: false, dbVersion: verInfo.version, legacyWriterActive: false };
    }
    const lockInfo = await isWriterLockHeldByOtherTab();
    const lsLeaseActive = hasFreshLegacyLsLease();
    if (!lockInfo.held && !lsLeaseActive) {
      return { ok: true, blocked: false, dbVersion: verInfo.version, legacyWriterActive: false };
    }
    // 다른 탭이 writer lock(또는 구판 LS lease)을 보유 중이고 DB는 아직 v1(또는 미생성)이다.
    // BroadcastChannel로 신판 프로브를 보내 실제 writer 신판 탭 응답이 있는지 확인한다.
    const ch = ensureProbeChannel();
    if (!ch) {
      _mixedState.blocked = true;
      _mixedState.reason = 'legacy_writer_active_no_bc';
      emitMixedEvent({ type: 'mixed_version_blocked', reason: 'legacy_writer_active_no_bc', dbVersion: verInfo.version });
      return {
        ok: true,
        blocked: true,
        reason: 'legacy_writer_active_no_bc',
        dbVersion: verInfo.version,
        legacyWriterActive: true
      };
    }
    const probeId = 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    const gotModernPong = await new Promise(resolve => {
      let settled = false;
      const onMsg = ev => {
        const m = ev && ev.data;
        if (m && m.type === 'hb_version_pong' && m.probeId === probeId && m.isWriter === true && Number(m.schemaVer) >= SCHEMA_VER) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            try { ch.removeEventListener('message', onMsg); } catch (_) {}
            resolve(true);
          }
        }
      };
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { ch.removeEventListener('message', onMsg); } catch (_) {}
          resolve(false);
        }
      }, timeoutMs);
      try {
        ch.addEventListener('message', onMsg);
        ch.postMessage({ type: 'hb_version_probe', tabId: _mixedState.tabId, probeId, schemaVer: SCHEMA_VER });
      } catch (_) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      }
    });

    if (!gotModernPong) {
      _mixedState.blocked = true;
      _mixedState.reason = 'legacy_writer_active';
      emitMixedEvent({ type: 'mixed_version_blocked', reason: 'legacy_writer_active', dbVersion: verInfo.version });
      return {
        ok: true,
        blocked: true,
        reason: 'legacy_writer_active',
        dbVersion: verInfo.version,
        legacyWriterActive: true
      };
    }
    return { ok: true, blocked: false, dbVersion: verInfo.version, legacyWriterActive: false };
  }

  // ── 3. IDB v2 연결 관리 (onblocked / onversionchange 포함) ──
  let _sharedDb = null;
  let _openPromise = null;

  function closeSharedDB() {
    if (_sharedDb) {
      try { _sharedDb.close(); } catch (_) {}
      _sharedDb = null;
    }
  }

  function openDBV2(opts) {
    if (_mixedState.versionChanged) {
      return Promise.reject(Object.assign(new Error('VERSION_CHANGED'), { code: 'VERSION_CHANGED' }));
    }
    if (_mixedState.blocked && !(opts && opts.allowBlockedRetry)) {
      return Promise.reject(Object.assign(new Error('MIXED_VERSION_BLOCKED'), { code: 'MIXED_VERSION_BLOCKED' }));
    }
    const signal = opts && opts.signal ? opts.signal : null;
    const explicitDeadline = (opts && Number.isFinite(opts.deadlineAt)) ? Number(opts.deadlineAt) : null;
    const defaultOpenMs = (opts && Number(opts.openTimeoutMs) > 0) ? Number(opts.openTimeoutMs) : TIMEOUTS.idbOpenMs;
    const deadlineAt = explicitDeadline !== null ? explicitDeadline : (Date.now() + defaultOpenMs);

    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return Promise.reject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
    }

    if (_sharedDb) {
      try {
        if (_sharedDb.objectStoreNames && _sharedDb.objectStoreNames.contains(STORE_ROOT)) {
          return Promise.resolve(_sharedDb);
        }
      } catch (_) {
        _sharedDb = null;
      }
    }
    if (_openPromise && !(opts && opts.forceReopen)) {
      // 이미 진행 중인 열기를 공유하되, 호출자의 공통 마감(deadlineAt/signal)을 넘기면 늦게 열린 연결을 쓰지 않는다.
      return new Promise((resolve, reject) => {
        let done = false;
        let waitTimer = null;
        const cleanup = () => {
          if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
          if (signal) {
            try { signal.removeEventListener('abort', onWaitCancel); } catch (_) {}
          }
        };
        const onWaitCancel = () => {
          if (done) return;
          done = true;
          cleanup();
          reject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
        };
        const rem = deadlineAt - Date.now();
        if (rem <= 0 || (signal && signal.aborted)) {
          onWaitCancel();
          return;
        }
        if (signal) {
          try { signal.addEventListener('abort', onWaitCancel, { once: true }); } catch (_) {}
        }
        waitTimer = setTimeout(onWaitCancel, rem);
        _openPromise.then(
          db => {
            if (done) return;
            done = true;
            cleanup();
            if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
              reject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
              return;
            }
            resolve(db);
          },
          err => {
            if (done) return;
            done = true;
            cleanup();
            reject(err);
          }
        );
      });
    }

    const p = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
        reject(Object.assign(new Error('no-idb'), { code: 'IDB_UNSUPPORTED' }));
        return;
      }
      let settled = false;
      const blockTimeoutMs = (opts && Number(opts.blockTimeoutMs) > 0) ? Number(opts.blockTimeoutMs) : 3000;
      const remainingOpenMs = deadlineAt - Date.now();
      if (remainingOpenMs <= 0 || (signal && signal.aborted)) {
        reject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
        return;
      }
      let blockTimer = null;
      let openTimer = null;
      const onSignalAbort = () => {
        doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
      };
      const clearTimers = () => {
        if (blockTimer) { clearTimeout(blockTimer); blockTimer = null; }
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        if (signal) {
          try { signal.removeEventListener('abort', onSignalAbort); } catch (_) {}
        }
      };
      const doneResolve = db => {
        if (settled) {
          try { db.close(); } catch (_) {}
          return;
        }
        settled = true;
        clearTimers();
        resolve(db);
      };
      const doneReject = err => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(err);
      };
      if (signal) {
        try { signal.addEventListener('abort', onSignalAbort, { once: true }); } catch (_) {}
      }
      openTimer = setTimeout(() => {
        doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
      }, remainingOpenMs);
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          // 구형 kv store는 삭제하지 않고 아카이브로 유지한다.
          if (!db.objectStoreNames.contains(STORE_LEGACY_KV)) {
            db.createObjectStore(STORE_LEGACY_KV);
          }
          if (!db.objectStoreNames.contains(STORE_ROOT)) {
            db.createObjectStore(STORE_ROOT);
          }
          if (!db.objectStoreNames.contains(STORE_AUX)) {
            db.createObjectStore(STORE_AUX);
          }
        };
        req.onblocked = () => {
          if (settled) return;
          _mixedState.blocked = true;
          _mixedState.reason = 'upgrade_blocked';
          const ch = ensureProbeChannel();
          if (ch) {
            try {
              ch.postMessage({
                type: 'schema_upgrade_required',
                tabId: _mixedState.tabId,
                targetSchema: SCHEMA_VER
              });
            } catch (_) {}
          }
          emitMixedEvent({ type: 'upgrade_blocked', targetSchema: SCHEMA_VER });
          if (!blockTimer) {
            blockTimer = setTimeout(() => {
              doneReject(Object.assign(new Error('UPGRADE_BLOCKED'), { code: 'UPGRADE_BLOCKED' }));
            }, blockTimeoutMs);
          }
        };
        req.onerror = () => {
          if (settled) return;
          const err = req.error || new Error('idb-err');
          doneReject(makeCodedError(err, classifyError(err)));
        };
        req.onsuccess = () => {
          const db = req.result;
          // 원칙 2: 마감 뒤 늦게 열린 연결은 _sharedDb에 올리지 않고 즉시 닫아 버린다.
          if (settled || isSignalOrDeadlineExpired(deadlineAt, signal)) {
            try { db.close(); } catch (_) {}
            doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
            return;
          }
          db.onversionchange = () => {
            _mixedState.versionChanged = true;
            _mixedState.blocked = true;
            _mixedState.reason = 'version_change';
            try { db.close(); } catch (_) {}
            if (_sharedDb === db) _sharedDb = null;
            emitMixedEvent({ type: 'version_change' });
          };
          db.onclose = () => {
            if (_sharedDb === db) _sharedDb = null;
          };
          _sharedDb = db;
          if (_mixedState.blocked && _mixedState.reason === 'upgrade_blocked') {
            _mixedState.blocked = false;
            _mixedState.reason = '';
          }
          doneResolve(db);
        };
      } catch (e) {
        doneReject(makeCodedError(e, classifyError(e)));
      }
    });

    const tracked = p.then(
      db => {
        if (_openPromise === tracked) _openPromise = null;
        return db;
      },
      err => {
        if (_openPromise === tracked) _openPromise = null;
        throw err;
      }
    );
    _openPromise = tracked;
    return tracked;
  }

  // ── 4. 단일 IDB v2 root_v2(원자적 읽기/쓰기 · 공통 마감 + tx.abort 확정 대기) ──
  function isValidRootRecord(rec) {
    return Boolean(
      rec && typeof rec === 'object' && !Array.isArray(rec) &&
      Number(rec.schemaVer) === SCHEMA_VER &&
      Number.isInteger(rec.rev) && rec.rev >= 0 &&
      Number.isInteger(rec.resetEpoch) && rec.resetEpoch >= 0 &&
      Number.isInteger(rec.restoreEpoch) && rec.restoreEpoch >= 0 &&
      rec.state && typeof rec.state === 'object' &&
      Array.isArray(rec.deviceConfirmed)
    );
  }

  async function readRoot(opts) {
    const signal = opts && opts.signal ? opts.signal : null;
    const deadlineAt = resolveDeadline(opts, TIMEOUTS.idbReadMs);
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, exists: false, root: null, errorCode: 'IDB_TIMEOUT' };
    }
    try {
      const db = await openDBV2(Object.assign({}, opts || {}, { deadlineAt, signal }));
      if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
        return { ok: false, exists: false, root: null, errorCode: 'IDB_TIMEOUT' };
      }
      const val = await new Promise((resolve, reject) => {
        let settled = false;
        let abortRequested = false;
        let reqSucceeded = false;
        let tx = null;
        let abortedReason = null;
        let lastTxError = null;
        let timer = null;

        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          if (signal) {
            try { signal.removeEventListener('abort', onDeadlineOrAbort); } catch (_) {}
          }
        };
        const doneResolve = v => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(v);
        };
        const doneReject = e => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        };
        const onDeadlineOrAbort = () => {
          if (settled) return;
          abortRequested = true;
          if (!abortedReason) abortedReason = 'IDB_TIMEOUT';
          if (tx) {
            try { tx.abort(); } catch (_) {}
          }
        };

        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (signal && signal.aborted)) {
          doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
          return;
        }
        try {
          tx = db.transaction(STORE_ROOT, 'readonly');
        } catch (e) {
          doneReject(makeCodedError(e, classifyError(e)));
          return;
        }
        if (signal) {
          try { signal.addEventListener('abort', onDeadlineOrAbort, { once: true }); } catch (_) {}
        }
        timer = setTimeout(onDeadlineOrAbort, remainingMs);

        const req = tx.objectStore(STORE_ROOT).get(ROOT_KEY);
        let resultVal;
        req.onsuccess = () => {
          reqSucceeded = true;
          resultVal = req.result;
        };
        req.onerror = () => {
          if (!abortedReason && req.error) abortedReason = classifyError(req.error);
          try { tx.abort(); } catch (_) {}
        };
        tx.oncomplete = () => {
          if (reqSucceeded) {
            doneResolve(resultVal === undefined ? null : resultVal);
            return;
          }
          const code = abortedReason || 'ABORTED';
          doneReject(makeCodedError(new Error(code), code));
        };
        tx.onerror = (ev) => {
          if (tx.error) lastTxError = tx.error;
          else if (ev && ev.target && ev.target.error) lastTxError = ev.target.error;
          if (!abortRequested && !abortedReason && lastTxError) {
            abortedReason = classifyError(lastTxError);
          }
        };
        tx.onabort = () => {
          const err = tx.error || lastTxError || new Error(abortedReason || 'idb-abort');
          doneReject(makeCodedError(err, abortedReason || classifyError(err)));
        };
      });
      if (val === null) {
        return { ok: true, exists: false, root: null };
      }
      if (!isValidRootRecord(val)) {
        return { ok: false, exists: true, root: null, errorCode: 'CORRUPT_ROOT' };
      }
      return { ok: true, exists: true, root: cloneJson(val) };
    } catch (err) {
      return {
        ok: false,
        exists: false,
        root: null,
        errorCode: extractErrorCode(err),
        error: err
      };
    }
  }

  function isPlainObject(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
  }

  function normalizeAuxOps(opts) {
    const ops = [];
    if (opts && Array.isArray(opts.auxSet)) {
      for (const pair of opts.auxSet) {
        if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0]) continue;
        ops.push({ op: 'set', key: pair[0], value: cloneJson(pair[1]) });
      }
    }
    if (opts && Array.isArray(opts.auxDel)) {
      for (const k of opts.auxDel) {
        if (typeof k !== 'string' || !k) continue;
        ops.push({ op: 'del', key: k });
      }
    }
    return ops;
  }

  async function commitRootAtomic(nextRoot, opts) {
    if (!isValidRootRecord(nextRoot)) {
      return { ok: false, code: 'INVALID_ROOT_RECORD', outcome: 'not_started' };
    }
    const checkPrevRev = opts && Number.isInteger(opts.expectedPrevRev) ? opts.expectedPrevRev : null;
    const signal = opts && opts.signal ? opts.signal : null;
    const deadlineAt = resolveDeadline(opts, TIMEOUTS.idbWriteMs);
    const auxOps = normalizeAuxOps(opts);
    const hasAuxOps = auxOps.length > 0;
    const pendingOp = (opts && opts.pendingOp && typeof opts.pendingOp === 'object') ? opts.pendingOp : null;
    const hasPendingOp = Boolean(pendingOp);
    const needAuxStore = hasAuxOps || hasPendingOp;
    const txStoreNames = needAuxStore ? [STORE_ROOT, STORE_AUX] : STORE_ROOT;

    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, code: 'IDB_TIMEOUT', outcome: 'not_started' };
    }

    const recordToWrite = cloneJson(nextRoot);
    let db;
    try {
      db = await openDBV2(Object.assign({}, opts || {}, { deadlineAt, signal }));
    } catch (openErr) {
      return {
        ok: false,
        code: extractErrorCode(openErr),
        outcome: 'not_started',
        error: openErr
      };
    }

    // 원칙 2: DB 열기가 마감을 넘겨 완료되었으면 그 연결로 쓰지 않는다.
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, code: 'IDB_TIMEOUT', outcome: 'not_started' };
    }

    try {
      const txOutcome = await new Promise((resolve, reject) => {
        let settled = false;
        let abortRequested = false;
        let putCalled = false;
        let putErrorSeen = false;
        let tx = null;
        let abortedReason = null;
        let lastTxError = null;
        let timer = null;
        let finalPendMap = null;
        let pendingChanged = false;
        let removedPendingEntries = [];

        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          if (signal) {
            try { signal.removeEventListener('abort', onDeadlineOrAbort); } catch (_) {}
          }
        };
        const doneResolve = v => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(v);
        };
        const doneReject = e => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        };
        const requestTxAbort = (reason) => {
          if (settled) return;
          abortRequested = true;
          if (!abortedReason) abortedReason = reason || 'IDB_TIMEOUT';
          // 원칙 2·4: tx.abort()만 호출하고 complete/abort/error 중 실제 확정 이벤트가 올 때까지
          // 트랜잭션 Promise(및 상위 잠금)를 유지한다. 여기서 doneReject를 바로 부르지 않는다.
          if (tx) {
            try { tx.abort(); } catch (_) {}
          }
        };
        const onDeadlineOrAbort = () => {
          requestTxAbort('IDB_TIMEOUT');
        };

        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (signal && signal.aborted)) {
          doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
          return;
        }

        try {
          tx = db.transaction(txStoreNames, 'readwrite');
        } catch (e) {
          doneReject(makeCodedError(e, classifyError(e)));
          return;
        }
        if (signal) {
          try { signal.addEventListener('abort', onDeadlineOrAbort, { once: true }); } catch (_) {}
        }
        timer = setTimeout(onDeadlineOrAbort, remainingMs);

        const store = tx.objectStore(STORE_ROOT);
        const auxStore = needAuxStore ? tx.objectStore(STORE_AUX) : null;

        tx.oncomplete = () => {
          if (putCalled && !putErrorSeen) {
            // 실제 IDB 커밋 완료: root_v2와 aux_v2(보조키 + pending_unconfirm)가 단일 트랜잭션에서 함께 확정됨
            doneResolve({
              root: recordToWrite,
              committedAfterDeadline: abortRequested,
              auxCommitted: hasAuxOps,
              pendingCommitted: hasPendingOp,
              pendingChanged,
              finalPendMap,
              removedPendingEntries
            });
            return;
          }
          const code = abortedReason || 'ABORTED';
          doneReject(makeCodedError(new Error(code), code));
        };
        tx.onerror = (ev) => {
          if (tx.error) lastTxError = tx.error;
          else if (ev && ev.target && ev.target.error) lastTxError = ev.target.error;
          if (!abortRequested && !abortedReason && lastTxError) {
            abortedReason = classifyError(lastTxError);
          }
        };
        tx.onabort = () => {
          const err = tx.error || lastTxError || new Error(abortedReason || 'idb-abort');
          doneReject(makeCodedError(err, abortedReason || classifyError(err)));
        };

        let rootReadDone = false;
        let rootVal;
        let pendReadDone = !hasPendingOp;
        let pendVal;
        let writesStarted = false;

        const tryStartWrites = () => {
          if (!rootReadDone || !pendReadDone || writesStarted) return;
          writesStarted = true;
          if (abortRequested || settled || isSignalOrDeadlineExpired(deadlineAt, signal)) {
            requestTxAbort('IDB_TIMEOUT');
            return;
          }
          const cur = rootVal;
          if (isValidRootRecord(cur)) {
            if (recordToWrite.rev <= cur.rev) {
              abortedReason = 'STALE_REV';
              try { tx.abort(); } catch (_) {}
              return;
            }
            if (checkPrevRev !== null && cur.rev !== checkPrevRev) {
              abortedReason = 'REV_MISMATCH';
              try { tx.abort(); } catch (_) {}
              return;
            }
          }
          if (hasPendingOp) {
            let curPendMap = new Map();
            const hadStored = pendVal !== undefined && pendVal !== null;
            if (hadStored) {
              const parsedPend = parsePendingPayloadStrict(pendVal);
              if (!parsedPend.ok) {
                abortedReason = parsedPend.errorCode || 'CORRUPT_PENDING_PAYLOAD';
                try { tx.abort(); } catch (_) {}
                return;
              }
              curPendMap = new Map(parsedPend.entries.map(e => [e.code, e]));
            }
            const applied = applyPendingOpToMap(curPendMap, pendingOp, hadStored);
            finalPendMap = applied.nextMap;
            pendingChanged = applied.changed;
            removedPendingEntries = applied.removedEntries;
          }
          try {
            const putReq = store.put(recordToWrite, ROOT_KEY);
            putReq.onerror = () => {
              putErrorSeen = true;
              if (!abortedReason && putReq.error) abortedReason = classifyError(putReq.error);
              try { tx.abort(); } catch (_) {}
            };
            if (auxStore && hasAuxOps) {
              const deletedAt = new Date().toISOString();
              for (const aop of auxOps) {
                const valToPut = aop.op === 'del'
                  ? { [AUX_DELETED_FLAG]: true, deletedAt }
                  : aop.value;
                const auxReq = auxStore.put(valToPut, aop.key);
                auxReq.onerror = () => {
                  putErrorSeen = true;
                  if (!abortedReason && auxReq.error) abortedReason = classifyError(auxReq.error);
                  try { tx.abort(); } catch (_) {}
                };
              }
            }
            if (auxStore && hasPendingOp && pendingChanged) {
              const pendReq = finalPendMap.size === 0
                ? auxStore.delete(PENDING_AUX_KEY)
                : auxStore.put(serializePendingMap(finalPendMap), PENDING_AUX_KEY);
              pendReq.onerror = () => {
                putErrorSeen = true;
                if (!abortedReason && pendReq.error) abortedReason = classifyError(pendReq.error);
                try { tx.abort(); } catch (_) {}
              };
            }
            putCalled = true;
          } catch (putErr) {
            putErrorSeen = true;
            abortedReason = classifyError(putErr);
            try { tx.abort(); } catch (_) {}
          }
        };

        try {
          const curReq = store.get(ROOT_KEY);
          curReq.onsuccess = () => {
            rootReadDone = true;
            rootVal = curReq.result;
            tryStartWrites();
          };
          curReq.onerror = () => {
            if (!abortedReason && curReq.error) abortedReason = classifyError(curReq.error);
            try { tx.abort(); } catch (_) {}
          };
          if (hasPendingOp) {
            const curPendReq = auxStore.get(PENDING_AUX_KEY);
            curPendReq.onsuccess = () => {
              pendReadDone = true;
              pendVal = curPendReq.result;
              tryStartWrites();
            };
            curPendReq.onerror = () => {
              if (!abortedReason && curPendReq.error) abortedReason = classifyError(curPendReq.error);
              try { tx.abort(); } catch (_) {}
            };
          }
        } catch (getErr) {
          abortedReason = classifyError(getErr);
          try { tx.abort(); } catch (_) {}
        }
      });

      // tx.oncomplete 확정 뒤에만 같은 창 빠른 읽기용 거울(메모리·sessionStorage)을 맞춘다.
      if (txOutcome.pendingCommitted && txOutcome.finalPendMap instanceof Map) {
        reconcileLocalPendingMirrorsAfterOp(txOutcome.finalPendMap, pendingOp, txOutcome.removedPendingEntries);
      }

      return {
        ok: true,
        root: txOutcome.root,
        outcome: 'committed',
        committedAfterDeadline: Boolean(txOutcome.committedAfterDeadline),
        auxCommitted: Boolean(txOutcome.auxCommitted),
        pendingCommitted: Boolean(txOutcome.pendingCommitted),
        remainingPendingCodes: txOutcome.finalPendMap instanceof Map
          ? Array.from(txOutcome.finalPendMap.keys())
          : undefined
      };
    } catch (err) {
      return {
        ok: false,
        code: extractErrorCode(err),
        outcome: 'aborted',
        error: err
      };
    }
  }

  // ── 5. 보조키(aux_v2 + 구형 kv 폴백) 읽기/쓰기/삭제 ──
  async function readStoreKey(storeName, key, opts) {
    const signal = opts && opts.signal ? opts.signal : null;
    const deadlineAt = resolveDeadline(opts, TIMEOUTS.idbReadMs);
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, exists: false, value: null, errorCode: 'IDB_TIMEOUT' };
    }
    try {
      const db = await openDBV2(Object.assign({}, opts || {}, { deadlineAt, signal }));
      if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
        return { ok: false, exists: false, value: null, errorCode: 'IDB_TIMEOUT' };
      }
      const val = await new Promise((resolve, reject) => {
        let settled = false;
        let abortRequested = false;
        let reqSucceeded = false;
        let tx = null;
        let abortedReason = null;
        let lastTxError = null;
        let timer = null;
        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          if (signal) { try { signal.removeEventListener('abort', onDeadlineOrAbort); } catch (_) {} }
        };
        const doneResolve = v => { if (!settled) { settled = true; cleanup(); resolve(v); } };
        const doneReject = e => { if (!settled) { settled = true; cleanup(); reject(e); } };
        const onDeadlineOrAbort = () => {
          if (settled) return;
          abortRequested = true;
          if (!abortedReason) abortedReason = 'IDB_TIMEOUT';
          if (tx) { try { tx.abort(); } catch (_) {} }
        };
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (signal && signal.aborted)) {
          doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
          return;
        }
        try {
          tx = db.transaction(storeName, 'readonly');
        } catch (e) {
          doneReject(makeCodedError(e, classifyError(e)));
          return;
        }
        if (signal) { try { signal.addEventListener('abort', onDeadlineOrAbort, { once: true }); } catch (_) {} }
        timer = setTimeout(onDeadlineOrAbort, remainingMs);

        const req = tx.objectStore(storeName).get(key);
        let resultVal;
        req.onsuccess = () => { reqSucceeded = true; resultVal = req.result; };
        req.onerror = () => {
          if (!abortedReason && req.error) abortedReason = classifyError(req.error);
          try { tx.abort(); } catch (_) {}
        };
        tx.oncomplete = () => {
          if (reqSucceeded) {
            doneResolve(resultVal === undefined ? null : resultVal);
            return;
          }
          const code = abortedReason || 'ABORTED';
          doneReject(makeCodedError(new Error(code), code));
        };
        tx.onerror = (ev) => {
          if (tx.error) lastTxError = tx.error;
          else if (ev && ev.target && ev.target.error) lastTxError = ev.target.error;
          if (!abortRequested && !abortedReason && lastTxError) abortedReason = classifyError(lastTxError);
        };
        tx.onabort = () => {
          const err = tx.error || lastTxError || new Error(abortedReason || 'idb-abort');
          doneReject(makeCodedError(err, abortedReason || classifyError(err)));
        };
      });
      return { ok: true, exists: val !== null, value: val };
    } catch (err) {
      return { ok: false, exists: false, value: null, errorCode: extractErrorCode(err) };
    }
  }

  function readLegacyLS(key) {
    try {
      if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') {
        return { ok: false, exists: false, value: null, errorCode: 'LS_UNSUPPORTED' };
      }
      const raw = localStorage.getItem(LS_PREFIX + key);
      if (raw === null) return { ok: true, exists: false, value: null };
      return { ok: true, exists: true, value: JSON.parse(raw) };
    } catch (err) {
      return { ok: false, exists: false, value: null, errorCode: classifyError(err) };
    }
  }

  function isAuxDeletedMarker(val) {
    return Boolean(val && typeof val === 'object' && val[AUX_DELETED_FLAG] === true);
  }

  async function readAux(key) {
    const v2 = await readStoreKey(STORE_AUX, key);
    if (!v2.ok) return v2;
    if (v2.exists) {
      if (isAuxDeletedMarker(v2.value)) {
        return { ok: true, exists: false, value: null, source: 'aux_v2_deleted' };
      }
      return { ok: true, exists: true, value: v2.value, source: 'aux_v2' };
    }
    // aux_v2에 없으면 구형 kv → LS 순으로 폴백 읽기 (원본 유지)
    const legIdb = await readStoreKey(STORE_LEGACY_KV, key);
    if (legIdb.ok && legIdb.exists) {
      return { ok: true, exists: true, value: legIdb.value, source: 'legacy_kv' };
    }
    if (!legIdb.ok) return legIdb;
    const legLs = readLegacyLS(key);
    if (legLs.ok && legLs.exists) {
      return { ok: true, exists: true, value: legLs.value, source: 'legacy_ls' };
    }
    if (!legLs.ok && legLs.errorCode !== 'LS_UNSUPPORTED') return legLs;
    return { ok: true, exists: false, value: null, source: null };
  }

  async function commitAuxAtomic(auxOpts, opts) {
    const auxOps = normalizeAuxOps(auxOpts);
    if (auxOps.length === 0) {
      return { ok: true, outcome: 'noop' };
    }
    const signal = opts && opts.signal ? opts.signal : null;
    const deadlineAt = resolveDeadline(opts, TIMEOUTS.idbWriteMs);
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, code: 'IDB_TIMEOUT', outcome: 'not_started' };
    }
    try {
      const db = await openDBV2(Object.assign({}, opts || {}, { deadlineAt, signal }));
      if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
        return { ok: false, code: 'IDB_TIMEOUT', outcome: 'not_started' };
      }
      await new Promise((resolve, reject) => {
        let settled = false;
        let abortRequested = false;
        let putCalled = false;
        let putErrorSeen = false;
        let tx = null;
        let abortedReason = null;
        let lastTxError = null;
        let timer = null;
        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          if (signal) { try { signal.removeEventListener('abort', onDeadlineOrAbort); } catch (_) {} }
        };
        const doneResolve = () => { if (!settled) { settled = true; cleanup(); resolve(); } };
        const doneReject = e => { if (!settled) { settled = true; cleanup(); reject(e); } };
        const onDeadlineOrAbort = () => {
          if (settled) return;
          abortRequested = true;
          if (!abortedReason) abortedReason = 'IDB_TIMEOUT';
          // 원칙 2: tx.abort() 호출 후 실제 oncomplete/onabort 확정까지 대기
          if (tx) { try { tx.abort(); } catch (_) {} }
        };
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (signal && signal.aborted)) {
          doneReject(makeCodedError(new Error('IDB_TIMEOUT'), 'IDB_TIMEOUT'));
          return;
        }
        try {
          tx = db.transaction(STORE_AUX, 'readwrite');
        } catch (e) {
          doneReject(makeCodedError(e, classifyError(e)));
          return;
        }
        if (signal) { try { signal.addEventListener('abort', onDeadlineOrAbort, { once: true }); } catch (_) {} }
        timer = setTimeout(onDeadlineOrAbort, remainingMs);

        tx.oncomplete = () => {
          if (putCalled && !putErrorSeen) {
            doneResolve();
            return;
          }
          const code = abortedReason || 'ABORTED';
          doneReject(makeCodedError(new Error(code), code));
        };
        tx.onerror = (ev) => {
          if (tx.error) lastTxError = tx.error;
          else if (ev && ev.target && ev.target.error) lastTxError = ev.target.error;
          if (!abortRequested && !abortedReason && lastTxError) abortedReason = classifyError(lastTxError);
        };
        tx.onabort = () => {
          const err = tx.error || lastTxError || new Error(abortedReason || 'idb-abort');
          doneReject(makeCodedError(err, abortedReason || classifyError(err)));
        };

        try {
          const auxStore = tx.objectStore(STORE_AUX);
          const deletedAt = new Date().toISOString();
          for (const aop of auxOps) {
            // 구형 kv/LS 원본은 삭제하지 않고 aux_v2에 삭제 톰스톤을 남겨 구형 보조키 부활을 차단한다.
            const valToPut = aop.op === 'del'
              ? { [AUX_DELETED_FLAG]: true, deletedAt }
              : aop.value;
            const putReq = auxStore.put(valToPut, aop.key);
            putReq.onerror = () => {
              putErrorSeen = true;
              if (!abortedReason && putReq.error) abortedReason = classifyError(putReq.error);
              try { tx.abort(); } catch (_) {}
            };
          }
          putCalled = true;
        } catch (e) {
          putErrorSeen = true;
          abortedReason = classifyError(e);
          try { tx.abort(); } catch (_) {}
        }
      });
      return { ok: true, outcome: 'committed' };
    } catch (err) {
      return { ok: false, code: extractErrorCode(err), outcome: 'aborted', error: err };
    }
  }

  async function writeAux(key, value, opts) {
    if (typeof key !== 'string' || !key) {
      return { ok: false, code: 'INVALID_AUX_KEY', outcome: 'not_started' };
    }
    return await commitAuxAtomic({ auxSet: [[key, value]] }, opts);
  }

  async function deleteAux(key, opts) {
    if (typeof key !== 'string' || !key) {
      return { ok: false, code: 'INVALID_AUX_KEY', outcome: 'not_started' };
    }
    return await commitAuxAtomic({ auxDel: [key] }, opts);
  }

  // ── 6. 해제 대기 기록(PendingUnconfirmStore) — IndexedDB aux_v2(원본) · 단일 트랜잭션 · tx.abort 마감 · Cache 쓰기 제거 ──
  // - 원본 저장소: IndexedDB aux_v2 키 'pending_unconfirm' (DB 버전 변경 없음)
  // - 같은 창 빠른 읽기용 거울: _memPendingMap + sessionStorage (판단 원본은 항상 IDB; 거울 실패로 IDB 확정 결과를 뒤집지 않음)
  // - _inFlightLocalPendingMap: 같은 창에서 방금 접수했거나 영구 IDB 쓰기 실패 시 현재 세션 시세 차단을 유지하는 임시 보호 맵
  // - 구형 Cache(hb_money_pending_v1): 쓰기 경로 완전 제거 · 부팅 시 1회 읽어 IDB로 이전(더 큰 minRev 유지) 후 삭제
  const _memPendingMap = new Map(); // code -> { code, opId, generation, minRev, targetConfirmed: false, ts }
  const _inFlightLocalPendingMap = new Map();
  const _cancelledPendingOpIds = new Set(); // 시간 초과/취소된 opId 지연 쓰기(zombie write) 차단
  let _pendingGenSeq = 0;
  let _legacyPendingCacheMigrated = false;

  function recordCancelledPendingOpId(opId) {
    if (!opId || typeof opId !== 'string') return;
    _cancelledPendingOpIds.add(opId);
    if (_cancelledPendingOpIds.size > 200) {
      const oldest = _cancelledPendingOpIds.values().next().value;
      if (oldest) _cancelledPendingOpIds.delete(oldest);
    }
  }

  function nextPendingGeneration() {
    const floor = Date.now() * 1000;
    _pendingGenSeq = Math.max(_pendingGenSeq + 1, floor);
    return _pendingGenSeq;
  }

  function extractPathname(reqOrUrl) {
    const raw = typeof reqOrUrl === 'string' ? reqOrUrl : (reqOrUrl && reqOrUrl.url ? reqOrUrl.url : '');
    if (!raw) return '';
    try {
      if (raw.startsWith('/')) return raw.split('?')[0];
      return new URL(raw).pathname;
    } catch (_) {
      return raw.split('?')[0];
    }
  }

  function isPendingOpCancelled(opId) {
    return Boolean(opId && _cancelledPendingOpIds.has(opId));
  }

  function normalizePendingEntry(raw) {
    if (!isPlainObject(raw)) return null;
    if (typeof raw.code !== 'string') return null;
    const code = normCode(raw.code);
    if (!code) return null;
    if (Object.prototype.hasOwnProperty.call(raw, 'opId') && raw.opId !== undefined && (typeof raw.opId !== 'string' || !raw.opId)) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'generation') && raw.generation !== undefined && (!Number.isInteger(raw.generation) || raw.generation < 0)) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'minRev') && raw.minRev !== undefined && (!Number.isInteger(raw.minRev) || raw.minRev < 0)) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(raw, 'ts') && raw.ts !== undefined && !Number.isFinite(Number(raw.ts))) {
      return null;
    }
    return {
      code,
      opId: typeof raw.opId === 'string' && raw.opId ? raw.opId : ('legacy_' + code),
      generation: Number.isInteger(raw.generation) && raw.generation >= 0 ? raw.generation : 0,
      minRev: Number.isInteger(raw.minRev) && raw.minRev >= 0 ? raw.minRev : 0,
      targetConfirmed: false,
      ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : 0
    };
  }

  function shouldIncomingReplaceExisting(existing, incoming, opts) {
    if (!existing) return true;
    const preferMinRev = Boolean(opts && opts.preferMinRev);
    const incMinRev = Number.isInteger(incoming.minRev) && incoming.minRev >= 0 ? incoming.minRev : 0;
    const curMinRev = Number.isInteger(existing.minRev) && existing.minRev >= 0 ? existing.minRev : 0;
    if (preferMinRev) {
      if (incMinRev !== curMinRev) return incMinRev > curMinRev;
      if (incoming.generation !== existing.generation) return incoming.generation > existing.generation;
      return incoming.ts >= existing.ts;
    }
    if (incMinRev > curMinRev) return true;
    if (incMinRev < curMinRev && !(opts && opts.incomingOmittedMinRev)) return false;
    if (incoming.generation !== existing.generation) return incoming.generation > existing.generation;
    return incoming.ts >= existing.ts;
  }

  function mergePendingMaps(baseMap, incomingEntries, opts) {
    const merged = new Map(baseMap);
    for (const raw of incomingEntries || []) {
      const e = normalizePendingEntry(raw);
      if (!e) continue;
      const prev = merged.get(e.code);
      if (shouldIncomingReplaceExisting(prev, e, opts)) {
        const nextMinRev = prev ? Math.max(prev.minRev || 0, e.minRev || 0) : (e.minRev || 0);
        merged.set(e.code, Object.assign({}, e, { minRev: nextMinRev }));
      }
    }
    return merged;
  }

  // 엄격 대기 기록 파서: 유효 JSON/객체여도 형식·내용이 손상되면 빈 목록이 아니라 실패(CORRUPT_PENDING_PAYLOAD)를 반환한다.
  function parsePendingPayloadStrict(parsed) {
    if (!isPlainObject(parsed)) {
      return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
    }
    const hasOwn = (k) => Object.prototype.hasOwnProperty.call(parsed, k);

    if (hasOwn('entry')) {
      if (!isPlainObject(parsed.entry)) {
        return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      }
      const one = normalizePendingEntry(parsed.entry);
      if (!one) return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      return { ok: true, entries: [one] };
    }

    if (hasOwn('code') || hasOwn('opId')) {
      if (typeof parsed.code !== 'string' || typeof parsed.opId !== 'string' || !parsed.opId) {
        return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      }
      const one = normalizePendingEntry(parsed);
      if (!one) return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      return { ok: true, entries: [one] };
    }

    if (hasOwn('entries')) {
      if (!isPlainObject(parsed.entries)) {
        return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      }
      const out = [];
      const seenCodes = new Set();
      for (const [k, raw] of Object.entries(parsed.entries)) {
        const one = normalizePendingEntry(raw);
        if (!one) return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
        const normKey = normCode(k);
        if (!normKey || normKey !== one.code) {
          return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
        }
        seenCodes.add(one.code);
        out.push(one);
      }
      if (hasOwn('codes')) {
        if (!Array.isArray(parsed.codes)) {
          return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
        }
        for (const rawCode of parsed.codes) {
          if (typeof rawCode !== 'string') return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
          const c = normCode(rawCode);
          if (!c || !seenCodes.has(c)) {
            return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
          }
        }
      }
      return { ok: true, entries: out };
    }

    if (hasOwn('codes')) {
      if (!Array.isArray(parsed.codes)) {
        return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      }
      if (hasOwn('seq') && parsed.seq !== undefined && (!Number.isInteger(parsed.seq) || parsed.seq < 0)) {
        return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
      }
      const seq = Number.isInteger(parsed.seq) && parsed.seq >= 0 ? parsed.seq : 0;
      const ts = parsed.savedAt ? (Date.parse(parsed.savedAt) || 0) : 0;
      const seen = new Set();
      const out = [];
      for (const rawCode of parsed.codes) {
        if (typeof rawCode !== 'string') return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
        const c = normCode(rawCode);
        if (!c) return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
        if (!seen.has(c)) {
          seen.add(c);
          out.push({
            code: c,
            opId: 'legacy_v1_' + seq + '_' + c,
            generation: seq,
            minRev: seq,
            targetConfirmed: false,
            ts
          });
        }
      }
      return { ok: true, entries: out };
    }

    return { ok: false, entries: [], errorCode: 'CORRUPT_PENDING_PAYLOAD' };
  }

  function applyPendingOpToMap(curMap, pendingOp, hadStoredRecord) {
    const nextMap = new Map(curMap);
    if (!pendingOp || typeof pendingOp !== 'object') {
      return { changed: false, removed: false, keptNewer: false, removedEntries: [], nextMap };
    }
    if (pendingOp.type === 'clear_all') {
      const limit = Number.isInteger(pendingOp.maxGeneration) ? pendingOp.maxGeneration : Infinity;
      const removedEntries = [];
      for (const [c, e] of Array.from(nextMap.entries())) {
        if (e.generation <= limit) {
          nextMap.delete(c);
          removedEntries.push(e);
        }
      }
      const changed = removedEntries.length > 0 || (Boolean(hadStoredRecord) && nextMap.size === 0);
      return { changed, removed: removedEntries.length > 0, keptNewer: nextMap.size > 0, removedEntries, nextMap };
    }
    if (pendingOp.type === 'clear_code') {
      const c = normCode(pendingOp.code);
      if (!c) {
        return { changed: false, removed: false, keptNewer: false, removedEntries: [], nextMap };
      }
      const existing = nextMap.get(c);
      if (!existing) {
        return { changed: false, removed: false, keptNewer: false, removedEntries: [], nextMap };
      }
      const targetOpId = typeof pendingOp.opId === 'string' ? pendingOp.opId : '';
      const targetGen = Number.isInteger(pendingOp.generation) ? pendingOp.generation : -1;
      const isNewerConfirm = Boolean(pendingOp.isConfirmCommit);
      let shouldRemove = false;
      if (targetOpId && existing.opId === targetOpId && (targetGen < 0 || existing.generation === targetGen)) {
        shouldRemove = true;
      } else if (isNewerConfirm && targetGen >= 0 && targetGen >= existing.generation) {
        shouldRemove = true;
      } else if (!targetOpId && !isNewerConfirm && targetGen >= 0 && existing.generation <= targetGen) {
        shouldRemove = true;
      }
      if (!shouldRemove) {
        return { changed: false, removed: false, keptNewer: true, removedEntries: [], nextMap };
      }
      nextMap.delete(c);
      return { changed: true, removed: true, keptNewer: false, removedEntries: [existing], nextMap };
    }
    return { changed: false, removed: false, keptNewer: false, removedEntries: [], nextMap };
  }

  function serializePendingMap(map) {
    const entriesObj = {};
    const codes = [];
    for (const [c, e] of map.entries()) {
      entriesObj[c] = e;
      codes.push(c);
    }
    return {
      version: 2,
      savedAt: new Date().toISOString(),
      codes,
      entries: entriesObj
    };
  }

  // 같은 창 빠른 읽기용 거울(sessionStorage · 메모리): 실패해도 IDB 원본 결과를 뒤집지 않는다.
  function writeSessionPendingMap(map) {
    try {
      if (typeof sessionStorage === 'undefined' || typeof sessionStorage.setItem !== 'function') {
        return false;
      }
      if (map.size === 0) {
        sessionStorage.removeItem(SESSION_PENDING_KEY_V2);
        sessionStorage.removeItem(SESSION_PENDING_KEY_V1);
      } else {
        sessionStorage.setItem(SESSION_PENDING_KEY_V2, JSON.stringify(serializePendingMap(map)));
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  function syncPendingMirrorsBestEffort(map) {
    _memPendingMap.clear();
    if (map instanceof Map) {
      for (const [c, e] of map.entries()) {
        if (e && !isPendingOpCancelled(e.opId)) {
          _memPendingMap.set(c, e);
        }
      }
    }
    return writeSessionPendingMap(_memPendingMap);
  }

  function reconcileLocalPendingMirrorsAfterOp(idbNextMap, pendingOp, removedEntries) {
    if (pendingOp && pendingOp.type === 'clear_all') {
      const limit = Number.isInteger(pendingOp.maxGeneration) ? pendingOp.maxGeneration : Infinity;
      for (const [c, e] of Array.from(_inFlightLocalPendingMap.entries())) {
        if (e.generation <= limit) _inFlightLocalPendingMap.delete(c);
      }
    } else if (pendingOp && pendingOp.type === 'clear_code') {
      const c = normCode(pendingOp.code);
      const localCur = c ? _inFlightLocalPendingMap.get(c) : null;
      if (localCur) {
        const appliedLocal = applyPendingOpToMap(new Map([[c, localCur]]), pendingOp, true);
        if (appliedLocal.removed) _inFlightLocalPendingMap.delete(c);
      }
    }
    if (Array.isArray(removedEntries)) {
      for (const re of removedEntries) {
        const cur = _inFlightLocalPendingMap.get(re.code);
        if (cur && (cur.opId === re.opId || cur.generation <= re.generation)) {
          _inFlightLocalPendingMap.delete(re.code);
        }
      }
    }
    const mirrorMap = new Map(idbNextMap instanceof Map ? idbNextMap : []);
    for (const [c, e] of Array.from(_inFlightLocalPendingMap.entries())) {
      if (isPendingOpCancelled(e.opId)) {
        _inFlightLocalPendingMap.delete(c);
        continue;
      }
      const prev = mirrorMap.get(c);
      if (shouldIncomingReplaceExisting(prev, e)) {
        mirrorMap.set(c, e);
      }
    }
    return syncPendingMirrorsBestEffort(mirrorMap);
  }

  function getPendingUnconfirmMirrorSync() {
    const merged = new Map(_memPendingMap);
    for (const [c, e] of _inFlightLocalPendingMap.entries()) {
      if (!isPendingOpCancelled(e.opId)) {
        const prev = merged.get(c);
        if (shouldIncomingReplaceExisting(prev, e)) merged.set(c, e);
      }
    }
    if (merged.size === 0 && typeof sessionStorage !== 'undefined' && typeof sessionStorage.getItem === 'function') {
      try {
        for (const k of [SESSION_PENDING_KEY_V2, SESSION_PENDING_KEY_V1]) {
          const raw = sessionStorage.getItem(k);
          if (raw === null) continue;
          const parsedRes = parsePendingPayloadStrict(JSON.parse(raw));
          if (parsedRes.ok) {
            for (const e of parsedRes.entries) {
              if (!isPendingOpCancelled(e.opId)) {
                const prev = merged.get(e.code);
                if (shouldIncomingReplaceExisting(prev, e)) merged.set(e.code, e);
              }
            }
          }
        }
      } catch (_) {}
    }
    return { codes: Array.from(merged.keys()), entries: Object.fromEntries(merged.entries()) };
  }

  // IndexedDB aux_v2 단일 readwrite 트랜잭션 기반 해제 대기 변경기
  // - IDB readwrite 트랜잭션은 겹치는 store(aux_v2)에서 생성 순서대로 실행되어 늦은 삭제 경합을 원천 차단한다.
  // - 마감/취소 시 tx.abort() 후 oncomplete/onabort 실제 확정 이벤트까지 대기한다(원칙 4).
  async function mutatePendingInIdb(mutatorFn, opts) {
    const signal = opts && opts.signal ? opts.signal : null;
    const opId = opts && typeof opts.opId === 'string' ? opts.opId : '';
    const timeoutCode = (opts && typeof opts.timeoutCode === 'string' && opts.timeoutCode) ? opts.timeoutCode : 'PENDING_IO_TIMEOUT';
    const deadlineAt = resolveDeadline(opts, TIMEOUTS.pendingIoMs);

    if (opId && isPendingOpCancelled(opId)) {
      return { ok: false, outcome: 'not_started', readFailed: false, timedOut: false, cancelled: true, code: 'CANCELLED' };
    }
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, outcome: 'not_started', readFailed: true, timedOut: true, code: timeoutCode };
    }

    let db;
    try {
      db = await openDBV2(Object.assign({}, opts || {}, { deadlineAt, signal }));
    } catch (openErr) {
      const code = extractErrorCode(openErr);
      return {
        ok: false,
        outcome: 'not_started',
        readFailed: true,
        timedOut: code === 'IDB_TIMEOUT' || code === timeoutCode,
        code: code === 'IDB_TIMEOUT' ? timeoutCode : code,
        error: openErr
      };
    }

    if (opId && isPendingOpCancelled(opId)) {
      return { ok: false, outcome: 'not_started', readFailed: false, timedOut: false, cancelled: true, code: 'CANCELLED' };
    }
    if (isSignalOrDeadlineExpired(deadlineAt, signal)) {
      return { ok: false, outcome: 'not_started', readFailed: true, timedOut: true, code: timeoutCode };
    }

    let readSucceeded = false;
    try {
      const txOut = await new Promise((resolve, reject) => {
        let settled = false;
        let abortRequested = false;
        let opQueued = false;
        let putErrorSeen = false;
        let tx = null;
        let abortedReason = null;
        let lastTxError = null;
        let timer = null;
        let outNextMap = new Map();
        let outChanged = false;
        let outResult = null;

        const cleanup = () => {
          if (timer) { clearTimeout(timer); timer = null; }
          if (signal) {
            try { signal.removeEventListener('abort', onDeadlineOrAbort); } catch (_) {}
          }
        };
        const doneResolve = v => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(v);
        };
        const doneReject = e => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(e);
        };
        const requestTxAbort = (reason) => {
          if (settled) return;
          abortRequested = true;
          if (!abortedReason) abortedReason = reason || timeoutCode;
          // 원칙 4: tx.abort() 호출 후 실제 oncomplete/onabort 확정까지 대기
          if (tx) {
            try { tx.abort(); } catch (_) {}
          }
        };
        const onDeadlineOrAbort = () => {
          requestTxAbort((opId && isPendingOpCancelled(opId)) ? 'CANCELLED' : timeoutCode);
        };

        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0 || (signal && signal.aborted)) {
          doneReject(makeCodedError(new Error(timeoutCode), timeoutCode));
          return;
        }

        try {
          tx = db.transaction(STORE_AUX, 'readwrite');
        } catch (e) {
          doneReject(makeCodedError(e, classifyError(e)));
          return;
        }
        if (signal) {
          try { signal.addEventListener('abort', onDeadlineOrAbort, { once: true }); } catch (_) {}
        }
        timer = setTimeout(onDeadlineOrAbort, remainingMs);

        const auxStore = tx.objectStore(STORE_AUX);

        tx.oncomplete = () => {
          if (opQueued && !putErrorSeen) {
            doneResolve({
              committedAfterDeadline: abortRequested,
              nextMap: outNextMap,
              changed: outChanged,
              result: outResult
            });
            return;
          }
          const code = abortedReason || 'ABORTED';
          doneReject(makeCodedError(new Error(code), code));
        };
        tx.onerror = (ev) => {
          if (tx.error) lastTxError = tx.error;
          else if (ev && ev.target && ev.target.error) lastTxError = ev.target.error;
          if (!abortRequested && !abortedReason && lastTxError) {
            abortedReason = classifyError(lastTxError);
          }
        };
        tx.onabort = () => {
          const err = tx.error || lastTxError || new Error(abortedReason || 'idb-abort');
          doneReject(makeCodedError(err, abortedReason || classifyError(err)));
        };

        try {
          const curReq = auxStore.get(PENDING_AUX_KEY);
          curReq.onsuccess = () => {
            if (abortRequested || settled || isSignalOrDeadlineExpired(deadlineAt, signal) || (opId && isPendingOpCancelled(opId))) {
              requestTxAbort((opId && isPendingOpCancelled(opId)) ? 'CANCELLED' : timeoutCode);
              return;
            }
            const rawVal = curReq.result;
            const hadStored = rawVal !== undefined && rawVal !== null;
            let curMap = new Map();
            if (hadStored) {
              const parsedRes = parsePendingPayloadStrict(rawVal);
              if (!parsedRes.ok) {
                abortedReason = parsedRes.errorCode || 'CORRUPT_PENDING_PAYLOAD';
                try { tx.abort(); } catch (_) {}
                return;
              }
              curMap = new Map(parsedRes.entries.map(e => [e.code, e]));
            }
            readSucceeded = true;

            let mut;
            try {
              mut = mutatorFn(curMap, hadStored);
            } catch (mutErr) {
              putErrorSeen = true;
              abortedReason = classifyError(mutErr);
              try { tx.abort(); } catch (_) {}
              return;
            }
            if (!mut || mut.abortCode) {
              abortedReason = (mut && mut.abortCode) || 'ABORTED';
              try { tx.abort(); } catch (_) {}
              return;
            }
            outNextMap = mut.nextMap instanceof Map ? mut.nextMap : curMap;
            outChanged = Boolean(mut.changed);
            outResult = mut.result || null;

            if (outChanged) {
              try {
                const wr = outNextMap.size === 0
                  ? auxStore.delete(PENDING_AUX_KEY)
                  : auxStore.put(serializePendingMap(outNextMap), PENDING_AUX_KEY);
                wr.onerror = () => {
                  putErrorSeen = true;
                  if (!abortedReason && wr.error) abortedReason = classifyError(wr.error);
                  try { tx.abort(); } catch (_) {}
                };
              } catch (wrErr) {
                putErrorSeen = true;
                abortedReason = classifyError(wrErr);
                try { tx.abort(); } catch (_) {}
                return;
              }
            }
            opQueued = true;
          };
          curReq.onerror = () => {
            if (!abortedReason && curReq.error) abortedReason = classifyError(curReq.error);
            try { tx.abort(); } catch (_) {}
          };
        } catch (getErr) {
          abortedReason = classifyError(getErr);
          try { tx.abort(); } catch (_) {}
        }
      });

      return {
        ok: true,
        outcome: 'committed',
        committedAfterDeadline: Boolean(txOut.committedAfterDeadline),
        nextMap: txOut.nextMap,
        changed: txOut.changed,
        result: txOut.result
      };
    } catch (err) {
      const code = extractErrorCode(err);
      return {
        ok: false,
        outcome: 'aborted',
        readFailed: !readSucceeded,
        timedOut: code === timeoutCode || code === 'IDB_TIMEOUT',
        cancelled: code === 'CANCELLED',
        code,
        error: err
      };
    }
  }

  // 구형 Cache(hb_money_pending_v1) 1회 읽기 전용 헬퍼 (쓰기 경로 없음)
  async function readLegacyPendingCacheOnce() {
    if (typeof caches === 'undefined' || !caches || typeof caches.open !== 'function') {
      return { ok: true, supported: false, exists: false, entries: [], keysToDelete: [] };
    }
    try {
      if (typeof caches.has === 'function') {
        const hasCache = await caches.has(LEGACY_PENDING_CACHE_NAME);
        if (!hasCache) {
          return { ok: true, supported: true, exists: false, entries: [], keysToDelete: [] };
        }
      }
      const cache = await caches.open(LEGACY_PENDING_CACHE_NAME);
      let entries = [];
      const keysToDelete = [];
      const seenPaths = new Set();

      if (typeof cache.keys === 'function') {
        const reqs = await cache.keys();
        for (const req of reqs || []) {
          const p = extractPathname(req);
          if (!p) continue;
          if (p === LEGACY_PENDING_CACHE_KEY_V1 || p === LEGACY_PENDING_CACHE_KEY_V2 || p.startsWith(LEGACY_PENDING_CACHE_ITEM_PREFIX)) {
            if (seenPaths.has(p)) continue;
            seenPaths.add(p);
            const res = await cache.match(req);
            if (!res) continue;
            const parsed = await res.json();
            const parsedRes = parsePendingPayloadStrict(parsed);
            if (!parsedRes.ok) {
              return { ok: false, supported: true, exists: true, entries: [], keysToDelete: [], errorCode: parsedRes.errorCode || 'CORRUPT_PENDING_PAYLOAD' };
            }
            entries = entries.concat(parsedRes.entries);
            keysToDelete.push(req);
          }
        }
      }
      for (const key of [LEGACY_PENDING_CACHE_KEY_V1, LEGACY_PENDING_CACHE_KEY_V2]) {
        if (seenPaths.has(key)) continue;
        const res = await cache.match(key);
        if (!res) continue;
        const parsed = await res.json();
        const parsedRes = parsePendingPayloadStrict(parsed);
        if (!parsedRes.ok) {
          return { ok: false, supported: true, exists: true, entries: [], keysToDelete: [], errorCode: parsedRes.errorCode || 'CORRUPT_PENDING_PAYLOAD' };
        }
        entries = entries.concat(parsedRes.entries);
        keysToDelete.push(key);
      }
      return { ok: true, supported: true, exists: true, entries, keysToDelete };
    } catch (err) {
      return { ok: false, supported: true, exists: true, entries: [], keysToDelete: [], errorCode: extractErrorCode(err) };
    }
  }

  // 부팅 1회 구형 Cache(hb_money_pending_v1) → IDB aux_v2 이전
  // - 같은 코드면 더 큰 minRev 유지
  // - IDB 이전 성공 후에만 옛 Cache 삭제
  // - 이전 실패 시 옛 Cache를 절대 지우지 않고 해당 코드는 차단 유지
  async function migrateLegacyPendingCache(opts) {
    if (_legacyPendingCacheMigrated && !(opts && opts.force)) {
      return { ok: true, status: 'already_migrated', migratedCount: 0 };
    }
    const leg = await readLegacyPendingCacheOnce();
    if (!leg.ok) {
      return {
        ok: false,
        status: 'legacy_cache_read_failed',
        readFailed: true,
        preservedLegacyCache: true,
        errorCode: leg.errorCode || 'CACHE_READ_FAILED'
      };
    }
    if (!leg.supported || !leg.exists) {
      _legacyPendingCacheMigrated = true;
      return { ok: true, status: leg.supported ? 'empty' : 'unsupported', migratedCount: 0 };
    }
    if (leg.entries.length > 0) {
      const txRes = await mutatePendingInIdb((curMap) => {
        const nextMap = mergePendingMaps(curMap, leg.entries, { preferMinRev: true });
        return { changed: true, nextMap, result: { mergedCount: leg.entries.length } };
      }, Object.assign({}, opts || {}, { timeoutCode: 'IDB_TIMEOUT' }));
      if (!txRes.ok) {
        return {
          ok: false,
          status: 'idb_write_failed',
          preservedLegacyCache: true,
          errorCode: txRes.code || 'IDB_ERROR',
          blockedCodes: Array.from(new Set(leg.entries.map(e => e.code)))
        };
      }
      syncPendingMirrorsBestEffort(txRes.nextMap);
    }
    let cacheDeleted = true;
    try {
      const cache = await caches.open(LEGACY_PENDING_CACHE_NAME);
      for (const k of leg.keysToDelete) {
        await cache.delete(k);
      }
      const remaining = typeof cache.keys === 'function' ? await cache.keys() : [];
      if ((!remaining || remaining.length === 0) && typeof caches.delete === 'function') {
        await caches.delete(LEGACY_PENDING_CACHE_NAME);
      }
    } catch (_) {
      cacheDeleted = false;
    }
    if (cacheDeleted) {
      _legacyPendingCacheMigrated = true;
    }
    return {
      ok: true,
      status: leg.entries.length > 0 ? 'migrated' : 'cleaned_empty',
      migratedCount: leg.entries.length,
      cacheDeleted
    };
  }

  async function readPendingUnconfirmStrict(opts) {
    const idbRes = await readStoreKey(STORE_AUX, PENDING_AUX_KEY, opts);
    if (!idbRes || idbRes.ok !== true) {
      const errCode = (idbRes && idbRes.errorCode) || 'IDB_ERROR';
      return {
        ok: false,
        readFailed: true,
        timedOut: errCode === 'IDB_TIMEOUT' || errCode === 'PENDING_READ_TIMEOUT',
        idbOk: false,
        cacheOk: true,
        sessionOk: false,
        legacyCacheUnmigrated: false,
        errorCode: errCode,
        entries: {},
        codes: []
      };
    }

    let merged = new Map();
    if (idbRes.exists && idbRes.value !== null && idbRes.value !== undefined) {
      const parsedRes = parsePendingPayloadStrict(idbRes.value);
      if (!parsedRes.ok) {
        return {
          ok: false,
          readFailed: true,
          timedOut: false,
          idbOk: false,
          cacheOk: true,
          sessionOk: false,
          legacyCacheUnmigrated: false,
          errorCode: parsedRes.errorCode || 'CORRUPT_PENDING_PAYLOAD',
          entries: {},
          codes: []
        };
      }
      merged = mergePendingMaps(merged, parsedRes.entries);
    }

    // 구형 Cache가 아직 이전·삭제되지 않았으면(이전 실패 또는 읽기전용 부팅) 읽기 전용으로 합쳐 차단을 유지한다.
    let legacyCacheUnmigrated = false;
    let cacheOk = true;
    if (!_legacyPendingCacheMigrated) {
      const leg = await readLegacyPendingCacheOnce();
      if (!leg.ok) {
        return {
          ok: false,
          readFailed: true,
          timedOut: false,
          idbOk: true,
          cacheOk: false,
          sessionOk: false,
          legacyCacheUnmigrated: true,
          errorCode: leg.errorCode || 'CACHE_READ_FAILED',
          entries: {},
          codes: []
        };
      }
      if (!leg.supported || !leg.exists) {
        _legacyPendingCacheMigrated = true;
      } else if (leg.entries.length > 0) {
        legacyCacheUnmigrated = true;
        merged = mergePendingMaps(merged, leg.entries, { preferMinRev: true });
      }
    }

    // 같은 창에서 방금 접수했거나 영구 IDB 쓰기에 실패한 보호 항목 합치기 (세션 거울은 합치지 않음: IDB가 원본)
    for (const [c, e] of Array.from(_inFlightLocalPendingMap.entries())) {
      if (isPendingOpCancelled(e.opId)) {
        _inFlightLocalPendingMap.delete(c);
        continue;
      }
      const prev = merged.get(c);
      if (shouldIncomingReplaceExisting(prev, e)) {
        merged.set(c, e);
      }
    }

    // 취소된 opId가 늦게 IDB에 남았더라도 읽기에서 제외하고 직렬 IDB 트랜잭션으로 정리
    const staleCancelled = [];
    for (const [c, e] of Array.from(merged.entries())) {
      if (e && isPendingOpCancelled(e.opId)) {
        merged.delete(c);
        staleCancelled.push(e);
        const memCur = _memPendingMap.get(c);
        if (memCur && memCur.opId === e.opId) _memPendingMap.delete(c);
        const inflightCur = _inFlightLocalPendingMap.get(c);
        if (inflightCur && inflightCur.opId === e.opId) _inFlightLocalPendingMap.delete(c);
      }
    }
    if (staleCancelled.length > 0) {
      for (const se of staleCancelled) {
        clearPendingUnconfirmIfMatched(se.code, { opId: se.opId, generation: se.generation }).catch(() => {});
      }
    }

    const sessionOk = syncPendingMirrorsBestEffort(merged);
    const entries = {};
    const codes = [];
    for (const [c, e] of merged.entries()) {
      entries[c] = e;
      codes.push(c);
    }
    return {
      ok: true,
      readFailed: false,
      timedOut: false,
      idbOk: true,
      cacheOk,
      sessionOk,
      legacyCacheUnmigrated,
      entries,
      codes
    };
  }

  function markPendingUnconfirmSyncMem(code, meta) {
    const c = normCode(code);
    if (!c) return null;
    const gen = (meta && Number.isInteger(meta.generation) && meta.generation > 0)
      ? meta.generation
      : nextPendingGeneration();
    if (gen > _pendingGenSeq) _pendingGenSeq = gen;
    const hasExplicitMinRev = Boolean(meta && Number.isInteger(meta.minRev) && meta.minRev >= 0);
    const incomingOmittedMinRev = !hasExplicitMinRev;
    const entry = {
      code: c,
      opId: (meta && typeof meta.opId === 'string' && meta.opId) ? meta.opId : ('unconf_' + gen + '_' + Math.random().toString(36).slice(2, 6)),
      generation: gen,
      minRev: hasExplicitMinRev ? meta.minRev : 0,
      targetConfirmed: false,
      ts: Date.now()
    };
    const prevInflight = _inFlightLocalPendingMap.get(c);
    if (shouldIncomingReplaceExisting(prevInflight, entry, { incomingOmittedMinRev })) {
      const nextMinRev = prevInflight ? Math.max(prevInflight.minRev || 0, entry.minRev || 0) : entry.minRev;
      _inFlightLocalPendingMap.set(c, Object.assign({}, entry, { minRev: nextMinRev }));
    }
    const prevMem = _memPendingMap.get(c);
    if (shouldIncomingReplaceExisting(prevMem, entry, { incomingOmittedMinRev })) {
      const nextMinRev = prevMem ? Math.max(prevMem.minRev || 0, entry.minRev || 0) : entry.minRev;
      _memPendingMap.set(c, Object.assign({}, entry, { minRev: nextMinRev }));
    }
    writeSessionPendingMap(_memPendingMap);
    const ch = ensureProbeChannel();
    if (ch) {
      try {
        ch.postMessage({
          type: 'code_unconfirm_pending',
          tabId: _mixedState.tabId,
          code: c,
          opId: entry.opId,
          generation: entry.generation,
          minRev: entry.minRev
        });
      } catch (_) {}
    }
    return entry;
  }

  function cancelPendingUnconfirm(code, meta) {
    const c = normCode(code);
    const targetOpId = meta && typeof meta.opId === 'string' ? meta.opId : '';
    const targetGen = meta && Number.isInteger(meta.generation) ? meta.generation : -1;
    if (targetOpId) recordCancelledPendingOpId(targetOpId);
    let removedMem = false;
    if (c) {
      const matchesTarget = (e) => Boolean(e && ((targetOpId && e.opId === targetOpId) || (!targetOpId && targetGen >= 0 && e.generation === targetGen)));
      if (matchesTarget(_inFlightLocalPendingMap.get(c))) {
        _inFlightLocalPendingMap.delete(c);
      }
      if (matchesTarget(_memPendingMap.get(c))) {
        _memPendingMap.delete(c);
        removedMem = true;
      }
      writeSessionPendingMap(_memPendingMap);
      if (targetOpId) {
        clearPendingUnconfirmIfMatched(c, { opId: targetOpId, generation: targetGen }).catch(() => {});
      }
    }
    return { ok: true, cancelled: true, removedMem };
  }

  // 해제 접수 시 크래시 보호(AT-10·AT-19): root 커밋보다 먼저 끝나는 별도 IDB aux_v2 readwrite 트랜잭션
  async function markPendingUnconfirm(code, meta) {
    const c = normCode(code);
    if (!c) return { ok: false, durableOk: false, idbOk: false, sessionOk: false, entry: null };
    const preOpId = (meta && typeof meta.opId === 'string' && meta.opId) ? meta.opId : '';
    const extSignal = meta && meta.signal ? meta.signal : null;
    if ((preOpId && _cancelledPendingOpIds.has(preOpId)) || (extSignal && extSignal.aborted)) {
      if (preOpId) recordCancelledPendingOpId(preOpId);
      return { ok: false, cancelled: true, durableOk: false, idbOk: false, sessionOk: false, entry: null };
    }
    const incomingOmittedMinRev = !(meta && Number.isInteger(meta.minRev) && meta.minRev >= 0);
    const entry = markPendingUnconfirmSyncMem(c, meta);
    if (!entry) return { ok: false, durableOk: false, idbOk: false, sessionOk: false, entry: null };
    const deadlineAt = resolveDeadline(meta, TIMEOUTS.pendingIoMs);

    const txRes = await mutatePendingInIdb((curMap) => {
      const nextMap = new Map(curMap);
      const prev = nextMap.get(c);
      if (!shouldIncomingReplaceExisting(prev, entry, { incomingOmittedMinRev })) {
        return { changed: false, nextMap, result: { keptExisting: true } };
      }
      const nextMinRev = prev ? Math.max(prev.minRev || 0, entry.minRev || 0) : (entry.minRev || 0);
      nextMap.set(c, Object.assign({}, entry, { minRev: nextMinRev }));
      return { changed: true, nextMap, result: { keptExisting: false } };
    }, {
      deadlineAt,
      signal: extSignal,
      opId: entry.opId,
      timeoutCode: 'PENDING_IO_TIMEOUT'
    });

    if (txRes.ok) {
      if (isPendingOpCancelled(entry.opId) || (extSignal && extSignal.aborted)) {
        // 마감 직전 커밋 경합: 해당 opId만 직렬 IDB 트랜잭션으로 정리
        try {
          await clearPendingUnconfirmIfMatched(entry.code, { opId: entry.opId, generation: entry.generation });
        } catch (_) {}
        cancelPendingUnconfirm(entry.code, { opId: entry.opId, generation: entry.generation });
        return {
          ok: false,
          cancelled: true,
          idbOk: false,
          durableOk: false,
          sessionOk: false,
          timedOut: Boolean(txRes.committedAfterDeadline),
          code: 'PENDING_IO_TIMEOUT',
          entry
        };
      }
      const inflightCur = _inFlightLocalPendingMap.get(c);
      if (inflightCur && inflightCur.opId === entry.opId) {
        _inFlightLocalPendingMap.delete(c);
      }
      const sessionOk = syncPendingMirrorsBestEffort(txRes.nextMap);
      return {
        ok: true,
        idbOk: true,
        durableOk: true,
        sessionOk,
        entry,
        warning: ''
      };
    }

    const errCode = txRes.code || 'IDB_ERROR';
    const timedOut = Boolean(txRes.timedOut);
    const cancelled = Boolean(txRes.cancelled);
    if (timedOut || cancelled) {
      cancelPendingUnconfirm(entry.code, { opId: entry.opId, generation: entry.generation });
      return {
        ok: false,
        cancelled,
        idbOk: false,
        durableOk: false,
        sessionOk: false,
        timedOut,
        code: timedOut ? 'PENDING_IO_TIMEOUT' : errCode,
        entry,
        warning: '해제 대기 기록이 제한 시간 내에 끝나지 않았습니다.'
      };
    }
    // 영구 IDB 쓰기 실패(QuotaExceeded/SecurityError/손상 등): 현재 세션에서는 _inFlightLocalPendingMap으로 조회 차단 유지
    const sessionOk = writeSessionPendingMap(_memPendingMap);
    return {
      ok: false,
      idbOk: false,
      durableOk: false,
      sessionOk,
      timedOut: false,
      code: errCode,
      entry,
      warning: '해제 대기 기록을 영구 저장소에 쓰지 못했습니다. 현재 세션에서는 조회를 차단하지만 재시작 후 보호가 보장되지 않을 수 있습니다.'
    };
  }

  async function clearPendingUnconfirmIfMatched(code, meta) {
    const c = normCode(code);
    if (!c) return { ok: true, idbOk: true, durableOk: true, removed: false };
    const pendingOp = {
      type: 'clear_code',
      code: c,
      opId: meta && typeof meta.opId === 'string' ? meta.opId : '',
      generation: meta && Number.isInteger(meta.generation) ? meta.generation : -1,
      isConfirmCommit: Boolean(meta && meta.isConfirmCommit)
    };
    const opOpts = {
      deadlineAt: meta && Number.isFinite(meta.deadlineAt) ? Number(meta.deadlineAt) : undefined,
      timeoutMs: meta && Number(meta.timeoutMs) > 0 ? Number(meta.timeoutMs) : undefined,
      signal: meta && meta.signal ? meta.signal : null,
      timeoutCode: 'PENDING_IO_TIMEOUT'
    };

    const txRes = await mutatePendingInIdb((curMap, hadStored) => {
      const applied = applyPendingOpToMap(curMap, pendingOp, hadStored);
      return {
        changed: applied.changed,
        nextMap: applied.nextMap,
        result: { removed: applied.removed, keptNewer: applied.keptNewer, removedEntries: applied.removedEntries }
      };
    }, opOpts);

    if (!txRes.ok) {
      return {
        ok: false,
        idbOk: false,
        durableOk: false,
        readFailed: Boolean(txRes.readFailed),
        timedOut: Boolean(txRes.timedOut),
        code: txRes.code || 'PENDING_DELETE_FAILED',
        removed: false
      };
    }
    const r = txRes.result || {};
    const sessionOk = reconcileLocalPendingMirrorsAfterOp(txRes.nextMap, pendingOp, r.removedEntries);
    return {
      ok: true,
      idbOk: true,
      durableOk: true,
      sessionOk,
      removed: Boolean(r.removed),
      keptNewer: Boolean(r.keptNewer)
    };
  }

  async function clearAllPendingUnconfirmForReset(maxGeneration, opts) {
    const limit = Number.isInteger(maxGeneration) ? maxGeneration : Infinity;
    const pendingOp = { type: 'clear_all', maxGeneration: limit };
    const opOpts = {
      deadlineAt: opts && Number.isFinite(opts.deadlineAt) ? Number(opts.deadlineAt) : undefined,
      timeoutMs: opts && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : undefined,
      signal: opts && opts.signal ? opts.signal : null,
      timeoutCode: 'PENDING_IO_TIMEOUT'
    };

    const txRes = await mutatePendingInIdb((curMap, hadStored) => {
      const applied = applyPendingOpToMap(curMap, pendingOp, hadStored);
      return {
        changed: applied.changed,
        nextMap: applied.nextMap,
        result: { removedEntries: applied.removedEntries }
      };
    }, opOpts);

    if (!txRes.ok) {
      return {
        ok: false,
        idbOk: false,
        durableOk: false,
        readFailed: Boolean(txRes.readFailed),
        timedOut: Boolean(txRes.timedOut),
        code: txRes.code || 'PENDING_CLEAR_FAILED'
      };
    }
    const r = txRes.result || {};
    const sessionOk = reconcileLocalPendingMirrorsAfterOp(txRes.nextMap, pendingOp, r.removedEntries);
    return {
      ok: true,
      idbOk: true,
      durableOk: true,
      sessionOk,
      removedEntries: r.removedEntries || []
    };
  }

  // ── 7. 구형(v1 kv + LS) → v2(root_v2 + aux_v2) 원자적·멱등 이전 ──
  function sanitizeLegacyStateForV2(savedObj) {
    const st = cloneJson(savedObj);
    if (!st || typeof st !== 'object') return null;
    if (!Array.isArray(st.acc) || st.acc.length !== 7) return null;
    // B8 & B9① 보호: 잘못된 종목 코드 1건이 전체 부팅·이전을 막지 않도록 비정상 객체/null만 정화하고,
    // 숫자형 code(예: 731246)는 문자열로 강제 변환하지 않아 quotes.js의 숫자형 거부 규칙을 그대로 유지한다.
    if (st.skd && Array.isArray(st.skd.accounts)) {
      for (const acc of st.skd.accounts) {
        if (!acc || !Array.isArray(acc.items)) continue;
        for (const it of acc.items) {
          if (!it || typeof it !== 'object') continue;
          if (it.code !== undefined && it.code !== null && typeof it.code !== 'string' && typeof it.code !== 'number') {
            it.code = '';
          }
        }
      }
    }
    return st;
  }

  function extractDevCodes(raw) {
    if (Array.isArray(raw)) return { codes: normCodeList(raw), pending: [] };
    if (raw && typeof raw === 'object') {
      return {
        codes: normCodeList(raw.codes),
        pending: normCodeList(raw.pending_unconfirm)
      };
    }
    return { codes: [], pending: [] };
  }

  function resolvePairCandidate(idbRes, lsRes, kind) {
    if (!idbRes || idbRes.ok !== true) {
      return { status: 'read_failed', source: null, rec: null, reason: kind + '_idb_read_failed' };
    }
    const idbRec = idbRes.exists ? unwrapLegacyRecord(idbRes.value) : null;
    if (idbRes.exists && !idbRec) {
      return { status: 'read_failed', source: null, rec: null, reason: kind + '_idb_corrupt_value' };
    }
    const lsRec = (lsRes && lsRes.ok && lsRes.exists) ? unwrapLegacyRecord(lsRes.value) : null;

    if (!idbRec && !lsRec) {
      // IDB가 비어 있는데 LS 읽기가 실패했거나 값이 손상됐다면 '없음'으로 오판하지 않고 보류한다.
      if (lsRes && !lsRes.ok && lsRes.errorCode !== 'LS_UNSUPPORTED') {
        return { status: 'read_failed', source: null, rec: null, reason: kind + '_ls_read_failed_when_idb_empty' };
      }
      if (lsRes && lsRes.ok && lsRes.exists && !lsRec) {
        return { status: 'read_failed', source: null, rec: null, reason: kind + '_ls_corrupt_value_when_idb_empty' };
      }
      return { status: 'empty', source: null, rec: null };
    }
    if (idbRec && !lsRec) {
      // 구형 IDB 단독(LS 없음/용량부족/LS 읽기 실패 포함): IDB 정상 자료 그대로 채택 (B17① 보호)
      return { status: 'ok', source: 'idb', rec: idbRec };
    }
    if (!idbRec && lsRec) {
      // IDB가 ok && !exists로 정상 빈 상태임이 확인된 경우에만 LS 채택
      return { status: 'ok', source: 'ls', rec: lsRec };
    }
    // 둘 다 존재
    if (idbRec.seq > lsRec.seq) {
      return { status: 'ok', source: 'idb', rec: idbRec, otherRec: lsRec };
    }
    if (lsRec.seq > idbRec.seq) {
      return { status: 'ok', source: 'ls', rec: lsRec, otherRec: idbRec };
    }
    // 같은 seq
    let sameData = false;
    try {
      sameData = JSON.stringify(idbRec.data) === JSON.stringify(lsRec.data);
    } catch (_) {
      sameData = false;
    }
    if (sameData) {
      return { status: 'ok', source: 'both', rec: idbRec };
    }
    // 같은 seq인데 다른 내용: savedAt이 명확히 우열이 있을 때만 채택, 아니면 모호한 충돌
    if (idbRec.savedAt && lsRec.savedAt && idbRec.savedAt !== lsRec.savedAt) {
      return idbRec.savedAt > lsRec.savedAt
        ? { status: 'ok', source: 'idb', rec: idbRec, sameSeqResolvedByTime: true }
        : { status: 'ok', source: 'ls', rec: lsRec, sameSeqResolvedByTime: true };
    }
    return {
      status: 'ambiguous_conflict',
      source: null,
      rec: null,
      reason: kind + '_same_seq_different_data',
      idbSeq: idbRec.seq,
      lsSeq: lsRec.seq
    };
  }

  async function collectLegacyAuxForMigration(ioOpts) {
    const results = {};
    const toWrite = [];
    for (const key of AUX_KEYS) {
      try {
        const existing = await readStoreKey(STORE_AUX, key, ioOpts);
        if (!existing || existing.ok !== true || typeof existing.exists !== 'boolean') {
          results[key] = 'aux_read_failed';
          continue;
        }
        if (existing.exists) {
          results[key] = 'already_migrated';
          continue;
        }
        const legIdb = await readStoreKey(STORE_LEGACY_KV, key, ioOpts);
        if (!legIdb || legIdb.ok !== true || typeof legIdb.exists !== 'boolean') {
          // 보조키 읽기 실패로 본 상태 이전을 중단하지 않고 원본 보존(추후 재시도 가능)
          results[key] = 'legacy_read_failed_deferred';
          continue;
        }
        let val = null;
        let found = false;
        if (legIdb.exists) {
          val = legIdb.value;
          found = true;
        } else {
          const legLs = readLegacyLS(key);
          if (!legLs || (!legLs.ok && legLs.errorCode !== 'LS_UNSUPPORTED')) {
            // LS 읽기 오류를 빈 값(empty)으로 기록하지 않고 이전을 보류한다.
            results[key] = 'legacy_ls_read_failed_deferred';
            continue;
          }
          if (legLs.ok && legLs.exists) {
            val = legLs.value;
            found = true;
          }
        }
        if (found) {
          toWrite.push([key, val]);
        } else {
          results[key] = 'empty';
        }
      } catch (_) {
        results[key] = 'error_deferred';
      }
    }
    return { results, toWrite };
  }

  async function migrateAuxKeysBestEffort(opts) {
    const ioOpts = opts && (Number.isFinite(opts.deadlineAt) || opts.signal)
      ? { deadlineAt: opts.deadlineAt, signal: opts.signal }
      : undefined;
    const { results, toWrite } = await collectLegacyAuxForMigration(ioOpts);
    if (toWrite.length > 0) {
      const w = await commitAuxAtomic({ auxSet: toWrite }, ioOpts);
      for (const [key] of toWrite) {
        results[key] = w.ok ? 'migrated' : ('write_failed:' + w.code);
      }
    }
    return results;
  }

  async function migrateLegacyToV2(opts) {
    const env = checkEnvironment();
    if (!env.hasIndexedDB) {
      return { status: 'unsupported', readonly: true, warning: env.warning };
    }
    const ioOpts = opts && (Number.isFinite(opts.deadlineAt) || opts.signal)
      ? { deadlineAt: opts.deadlineAt, signal: opts.signal }
      : undefined;

    // 1) 혼합 버전 검사: 구판 쓰기 창이 살아 있으면 v2 업그레이드 보류
    if (!(opts && opts.skipMixedProbe)) {
      const probe = await probeActiveLegacyWriter(opts);
      if (!probe.ok) {
        return { status: 'deferred_read_error', readonly: true, errorCode: probe.errorCode };
      }
      if (probe.blocked) {
        return {
          status: 'mixed_version_blocked',
          readonly: true,
          reason: probe.reason,
          warning: '이전 버전 탭이 열려 있어 업그레이드를 대기 중입니다. 이전 탭을 닫거나 새로고침해 주세요.'
        };
      }
    }

    // 2) 이미 root_v2가 있으면 멱등 반환 (보조키 및 구형 Cache pending 1회 이전 포함)
    const existing = await readRoot(ioOpts);
    if (!existing.ok) {
      return { status: 'deferred_read_error', readonly: true, errorCode: existing.errorCode };
    }
    const readOnlyMode = Boolean(opts && opts.readOnly) || !env.canWriteSafely;
    if (existing.exists && existing.root) {
      let auxResults = null;
      let pendingCacheMig = null;
      if (!readOnlyMode) {
        try { auxResults = await migrateAuxKeysBestEffort(ioOpts); } catch (_) {}
        try { pendingCacheMig = await migrateLegacyPendingCache(ioOpts); } catch (_) {}
      }
      return { status: 'already_v2', readonly: readOnlyMode, root: existing.root, auxResults, pendingCacheMig };
    }
    if (readOnlyMode) {
      // 잠금 불가/읽기 전용 안전 모드에서는 잠금 없는 이전 쓰기를 수행하지 않는다.
      return { status: 'fresh_empty', readonly: true, root: null, warning: env.warning };
    }

    // 2-b) 부팅 시 구형 Cache(hb_money_pending_v1) 남은 기록을 1회 읽어 IDB aux_v2로 이전 후 삭제
    try { await migrateLegacyPendingCache(ioOpts); } catch (_) {}

    // 3) 구형 app_state, device_confirmed_codes(IDB + LS) 및 pending_unconfirm 읽기
    const [appIdb, devIdb, pendingRes] = await Promise.all([
      readStoreKey(STORE_LEGACY_KV, 'app_state', ioOpts),
      readStoreKey(STORE_LEGACY_KV, 'device_confirmed_codes', ioOpts),
      readPendingUnconfirmStrict(ioOpts)
    ]);
    const appLs = readLegacyLS('app_state');
    const devLs = readLegacyLS('device_confirmed_codes');

    // pending 읽기 실패 시 보수적으로 이전 보류(해제 코드 유실/재조회 방지)
    if (pendingRes.readFailed) {
      return { status: 'deferred_read_error', readonly: true, errorCode: 'PENDING_READ_FAILED' };
    }

    const appPick = resolvePairCandidate(appIdb, appLs, 'app_state');
    const devPick = resolvePairCandidate(devIdb, devLs, 'device_confirmed_codes');

    if (appPick.status === 'read_failed' || devPick.status === 'read_failed') {
      return {
        status: 'deferred_read_error',
        readonly: true,
        errorCode: appPick.reason || devPick.reason || 'LEGACY_READ_FAILED'
      };
    }

    if (appPick.status === 'ambiguous_conflict' || devPick.status === 'ambiguous_conflict') {
      return {
        status: 'ambiguous_conflict',
        readonly: true,
        reason: appPick.reason || devPick.reason,
        warning: '저장소 사본 사이에 충돌이 감지되어 자동 이전을 멈췄습니다. 이전 쓰기를 진행하지 않았으며 읽기 전용으로 열립니다.'
      };
    }

    // 구형 자료가 아예 없는 신규 설치
    if (appPick.status === 'empty' && devPick.status === 'empty') {
      return { status: 'fresh_empty', readonly: !env.canWriteSafely, root: null };
    }

    // 본문은 없는데 확인 목록만 남은 경우 → 신규 빈 상태로 보되 확인 목록 자동 적용 금지
    if (appPick.status === 'empty') {
      return { status: 'fresh_empty', readonly: !env.canWriteSafely, root: null };
    }

    const sanitizedState = sanitizeLegacyStateForV2(appPick.rec.data);
    if (!sanitizedState) {
      return {
        status: 'ambiguous_conflict',
        readonly: true,
        reason: 'invalid_legacy_app_state',
        warning: '구형 저장 상태 형식을 확인할 수 없어 자동 이전을 멈췄습니다. 이전 쓰기를 진행하지 않았으며 읽기 전용으로 열립니다.'
      };
    }

    // app_state와 device_confirmed_codes 조합 교차 검증 (필수 보완 3)
    const pendingSet = new Set(pendingRes.codes || []);
    let deviceConfirmed = [];
    const rawAppConfirmed = normCodeList(sanitizedState.userConfirmedCodes);
    const rawAppImported = normCodeList(sanitizedState.importedConfirmedCodes);

    if (devPick.status === 'ok' && devPick.rec) {
      const devExtracted = extractDevCodes(devPick.rec.data);
      const appSeq = appPick.rec.seq || 0;
      const devSeq = devPick.rec.seq || 0;
      const crossSingleSource = (appPick.source === 'idb' && devPick.source === 'ls') || (appPick.source === 'ls' && devPick.source === 'idb');

      // 1) 교차 매체 단독인데 seq가 2 이상 어긋나거나, devSeq가 appSeq보다 2세대 이상 앞선 비정상 분기
      if ((crossSingleSource && Math.abs(appSeq - devSeq) > 1) || devSeq > appSeq + 1) {
        return {
          status: 'ambiguous_conflict',
          readonly: true,
          reason: 'app_dev_cross_generation_mismatch',
          warning: '본문과 확인 목록의 저장 세대가 크게 어긋나 자동 이전을 멈췄습니다. 이전 쓰기를 진행하지 않았으며 읽기 전용으로 열립니다.'
        };
      }
      // 2) 같은 seq인데 초기화된 본문(resetEpoch > 0, 확인 목록 비어 있음)과 확인 목록이 모순되거나,
      //    같은 seq에서 저장 시각이 60초 이상 다르고 확인 목록 내용이 서로 다른 경우
      if (appSeq === devSeq) {
        const resetMismatch = Number(sanitizedState.resetEpoch) > 0 && rawAppConfirmed.length === 0 && devExtracted.codes.length > 0;
        const tApp = appPick.rec.savedAt ? Date.parse(appPick.rec.savedAt) : NaN;
        const tDev = devPick.rec.savedAt ? Date.parse(devPick.rec.savedAt) : NaN;
        const timeSkewed = Number.isFinite(tApp) && Number.isFinite(tDev) && Math.abs(tApp - tDev) > 60000;
        const codesDiffer = JSON.stringify(rawAppConfirmed.slice().sort()) !== JSON.stringify(devExtracted.codes.slice().sort());
        if (resetMismatch || (timeSkewed && codesDiffer)) {
          return {
            status: 'ambiguous_conflict',
            readonly: true,
            reason: resetMismatch ? 'app_reset_dev_conflict' : 'app_dev_same_seq_time_skew_conflict',
            warning: '본문과 확인 목록의 세대 정보가 일치하지 않아 자동 이전을 멈췄습니다. 이전 쓰기를 진행하지 않았으며 읽기 전용으로 열립니다.'
          };
        }
      }

      for (const c of devExtracted.pending) pendingSet.add(c);
      deviceConfirmed = devExtracted.codes;
      // appSeq > devSeq (본문이 더 최신 부분 커밋): dev와 app의 교집합으로 보수적 유지(미확인 자동승인 방지)
      if (appSeq > devSeq) {
        const appSet = new Set(rawAppConfirmed);
        deviceConfirmed = deviceConfirmed.filter(c => appSet.has(c));
      }
    } else {
      // 구형 v1 초기본 등 device_confirmed_codes 키가 아예 없는 경우: 자동 승인 금지(빈 기기 확인 목록, 기존 코드는 importedConfirmedCodes로 이관)
      deviceConfirmed = [];
      sanitizedState.importedConfirmedCodes = normCodeList([...rawAppImported, ...rawAppConfirmed]);
    }

    // pending_unconfirm 차감
    if (Array.isArray(sanitizedState.pending_unconfirm)) {
      for (const c of normCodeList(sanitizedState.pending_unconfirm)) pendingSet.add(c);
    }
    deviceConfirmed = deviceConfirmed.filter(c => !pendingSet.has(c));
    sanitizedState.userConfirmedCodes = deviceConfirmed.slice();
    sanitizedState.pending_unconfirm = Array.from(pendingSet);

    const maxSeq = Math.max(
      appPick.rec.seq || 0,
      (devPick.rec && devPick.rec.seq) || 0
    );
    const nextRoot = {
      schemaVer: SCHEMA_VER,
      rev: Math.max(1, maxSeq),
      resetEpoch: Number.isInteger(sanitizedState.resetEpoch) && sanitizedState.resetEpoch >= 0 ? sanitizedState.resetEpoch : 0,
      restoreEpoch: Number.isInteger(sanitizedState.restoreEpoch) && sanitizedState.restoreEpoch >= 0 ? sanitizedState.restoreEpoch : 0,
      savedAt: appPick.rec.savedAt || new Date().toISOString(),
      migratedFrom: {
        appSource: appPick.source,
        appSeq: appPick.rec.seq,
        devSource: devPick.source,
        devSeq: devPick.rec ? devPick.rec.seq : null,
        migratedAt: new Date().toISOString()
      },
      state: sanitizedState,
      deviceConfirmed: deviceConfirmed.slice()
    };

    // 4) 이전할 보조키를 미리 읽어 root_v2 + aux_v2 단일 readwrite 트랜잭션으로 함께 원자 기록한다
    //    (구형 kv · LS 원본은 절대 삭제하지 않으며, 읽기에 실패한 보조키는 보류해 다음 부팅에 재시도)
    const preAux = await collectLegacyAuxForMigration(ioOpts);
    const migCommitOpts = Object.assign({}, ioOpts || {}, preAux.toWrite.length > 0 ? { auxSet: preAux.toWrite } : {});
    const commitRes = await commitRootAtomic(nextRoot, migCommitOpts);
    if (!commitRes.ok) {
      // 다른 탭이 동시에 이전을 끝냈을 수 있으므로 재확인(멱등성)
      const retryRead = await readRoot(ioOpts);
      if (retryRead.ok && retryRead.exists && retryRead.root) {
        return { status: 'already_v2', readonly: !env.canWriteSafely, root: retryRead.root };
      }
      return { status: 'migration_write_failed', readonly: true, errorCode: commitRes.code };
    }

    const auxResults = Object.assign({}, preAux.results);
    for (const [key] of preAux.toWrite) {
      auxResults[key] = 'migrated';
    }
    return {
      status: 'migrated',
      readonly: !env.canWriteSafely,
      root: commitRes.root,
      auxResults
    };
  }

  // ── 8. 공개 API ──
  // ── 37판: PC 자동 자료 키 보관(별도 DB · 꺼낼 수 없는 CryptoKey만) + 로그인 왕복용 짧은 기록 ──
  // 돈 자료 저장소(hb_money_db)와 섞지 않는다. 값은 CryptoKey·키 지문·시각뿐(날 키 바이트 없음).
  const FEED_KEY_DB = 'hb_money_feedkey';
  const FEED_KEY_STORE = 'k';
  const FEED_SESSION_KEYS = new Set(['hbFeedDriveToken', 'hbFeedOAuthState']);
  const FEED_LOCAL_KEYS = new Set(['hbFeedSilentTryAt', 'hbUiLastMode']);
  function feedKeyDbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(FEED_KEY_DB, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(FEED_KEY_STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('키 저장소를 열지 못했어요'));
    });
  }
  async function feedKeyTx(mode, fn) {
    const db = await feedKeyDbOpen();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(FEED_KEY_STORE, mode);
        let out = null;
        const r = fn(tx.objectStore(FEED_KEY_STORE));
        if (r) r.onsuccess = () => { out = r.result === undefined ? null : r.result; };
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('aborted'));
      });
    } finally { db.close(); }
  }
  const feedKeyGet = name => feedKeyTx('readonly', s => s.get(name));
  const feedKeyPut = (name, rec) => feedKeyTx('readwrite', s => { s.put(rec, name); return null; });
  const feedKeyDel = name => feedKeyTx('readwrite', s => { s.delete(name); return null; });
  function feedSessionGet(k) { if (!FEED_SESSION_KEYS.has(k)) return null; try { return sessionStorage.getItem(k); } catch (_) { return null; } }
  function feedSessionSet(k, v) { if (!FEED_SESSION_KEYS.has(k)) return; try { sessionStorage.setItem(k, v); } catch (_) {} }
  function feedSessionDel(k) { if (!FEED_SESSION_KEYS.has(k)) return; try { sessionStorage.removeItem(k); } catch (_) {} }
  function feedLocalGet(k) { if (!FEED_LOCAL_KEYS.has(k)) return null; try { return localStorage.getItem(k); } catch (_) { return null; } }
  function feedLocalSet(k, v) { if (!FEED_LOCAL_KEYS.has(k)) return; try { localStorage.setItem(k, v); } catch (_) {} }

  const HBStorage = {
    feedKeyGet,
    feedKeyPut,
    feedKeyDel,
    feedSessionGet,
    feedSessionSet,
    feedSessionDel,
    feedLocalGet,
    feedLocalSet,
    DB_NAME,
    DB_VERSION,
    SCHEMA_VER,
    STORE_LEGACY_KV,
    STORE_ROOT,
    STORE_AUX,
    ROOT_KEY,
    PENDING_AUX_KEY,
    WRITER_LOCK_NAME,
    STORAGE_LOCK_NAME,
    SYNC_CHANNEL_NAME,
    TIMEOUTS,

    checkEnvironment,
    withNamedLock,
    withStorageLock,
    getMixedVersionState() {
      return {
        blocked: _mixedState.blocked,
        reason: _mixedState.reason,
        versionChanged: _mixedState.versionChanged
      };
    },
    onMixedVersionEvent(fn) {
      if (typeof fn === 'function') _mixedState.listeners.add(fn);
      return () => _mixedState.listeners.delete(fn);
    },
    ensureProbeChannel,
    setLocalWriterActive,
    isLegacyHandoffRequest,
    probeActiveLegacyWriter,
    getCurrentDbVersion,

    openDBV2,
    closeSharedDB,
    isValidRootRecord,
    readRoot,
    commitRootAtomic,

    readAux,
    writeAux,
    deleteAux,
    commitAuxAtomic,

    nextPendingGeneration,
    parsePendingPayloadStrict,
    getPendingUnconfirmMirrorSync,
    readPendingUnconfirmStrict,
    markPendingUnconfirmSyncMem,
    markPendingUnconfirm,
    cancelPendingUnconfirm,
    clearPendingUnconfirmIfMatched,
    clearAllPendingUnconfirmForReset,
    migrateLegacyPendingCache,

    migrateLegacyToV2,
    migrateAuxKeysBestEffort,
    resolvePairCandidate,
    sanitizeLegacyStateForV2,
    classifyError
  };

  ensureProbeChannel();

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = HBStorage;
  }
  global.HBStorage = HBStorage;
})(typeof globalThis !== 'undefined' ? globalThis : window);
