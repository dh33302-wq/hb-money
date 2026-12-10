// HB 은행앱 단일 저장소 Store (BUILD 36 · Phase 1)
// - 단일 쓰기 경로: enqueueOp(opSeq) -> withStorageLock -> readRoot -> HBReducer.reduce -> commitRootAtomic(tx.oncomplete) -> 불변 스냅샷 교체/알림
// - 복원/초기화 시 접수 순번(opSeq) 기준으로 선행 대기만 폐기하고 후행 대기는 보존
// - 실패/abort/QuotaExceeded 시 성공 표시·메모리 확정 금지, 대기 보존 및 백오프 재시도
// - 미래 PC→폰 확장 슬롯(SyncIngressPort) 빈 인터페이스 예약
(function (global) {
  'use strict';

  const RETRY_DELAYS_MS = [300, 1000, 3000];
  const DEFAULT_UNVERIFIED_MSG = '저장 상태를 확인하지 못했습니다 · 다시 불러오기';
  // 제한 시간: IDB 쓰기/읽기는 바깥 Promise.race 없이 storage.js에 공통 마감(deadlineAt)과 취소(tx.abort)를 전달한다.
  // 느린 휴대폰 콜드 열기·플래시 I/O 여유를 주면서도 인계 12000ms 상한 안에서 확정되도록 설정.
  const TIMEOUTS = {
    pendingPrepareMs: 3000,
    idbReadMs: 5000,
    idbWriteMs: 6000,
    stepIoMs: 6000,
    postCommitAuxMs: 2500
  };

  function normCodeSimple(raw) {
    if (typeof raw !== 'string') return '';
    if (global.HBQuotes && typeof global.HBQuotes.normalizeConfirmedCode === 'function') {
      return global.HBQuotes.normalizeConfirmedCode(raw) || '';
    }
    const s = raw.trim().toUpperCase();
    if (/^\d{6}$/.test(s)) return s;
    if (/^[A-Z]{1,6}(\.[A-Z]{1,2})?$/.test(s)) return s;
    return '';
  }

  function extractErrCode(err, fallback) {
    if (err && typeof err.code === 'string' && err.code) return err.code;
    const name = err && typeof err.name === 'string' ? err.name : '';
    if (name === 'SecurityError') return 'LOCK_REJECTED';
    if (name === 'NotSupportedError') return 'LOCK_UNAVAILABLE';
    if (name === 'AbortError') return 'ABORTED';
    if (name === 'QuotaExceededError') return 'QUOTA_EXCEEDED';
    return fallback || 'UNEXPECTED_ERROR';
  }

  function rootsEqualForReconcile(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.rev !== b.rev || a.resetEpoch !== b.resetEpoch || a.restoreEpoch !== b.restoreEpoch) return false;
    if ((a.savedAt || '') !== (b.savedAt || '')) return false;
    try {
      return JSON.stringify(a.deviceConfirmed || []) === JSON.stringify(b.deviceConfirmed || []) &&
        JSON.stringify(a.state || null) === JSON.stringify(b.state || null);
    } catch (_) {
      return false;
    }
  }

  function deepFreeze(obj) {
    if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
    Object.freeze(obj);
    for (const k of Object.keys(obj)) {
      deepFreeze(obj[k]);
    }
    return obj;
  }

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_) { return v; }
  }

  function createStore(options) {
    const opts = options || {};
    const storage = opts.storage || global.HBStorage;
    const reducer = opts.reducer || global.HBReducer;
    const getDefaultSnapshot = typeof opts.getDefaultSnapshot === 'function' ? opts.getDefaultSnapshot : () => null;
    const isWriterAllowed = typeof opts.isWriterAllowed === 'function' ? opts.isWriterAllowed : () => true;
    const pendingPrepareTimeoutMs = (Number(opts.pendingPrepareTimeoutMs) > 0) ? Number(opts.pendingPrepareTimeoutMs) : TIMEOUTS.pendingPrepareMs;
    const idbReadTimeoutMs = (Number(opts.idbReadTimeoutMs) > 0) ? Number(opts.idbReadTimeoutMs) : TIMEOUTS.idbReadMs;
    const idbWriteTimeoutMs = (Number(opts.idbWriteTimeoutMs) > 0)
      ? Number(opts.idbWriteTimeoutMs)
      : ((Number(opts.stepTimeoutMs) > 0) ? Number(opts.stepTimeoutMs) : TIMEOUTS.idbWriteMs);
    const postCommitAuxTimeoutMs = (Number(opts.postCommitAuxTimeoutMs) > 0) ? Number(opts.postCommitAuxTimeoutMs) : TIMEOUTS.postCommitAuxMs;
    const withLock = typeof opts.withStorageLock === 'function'
      ? opts.withStorageLock
      : (storage && typeof storage.withStorageLock === 'function'
          ? (fn, lOpts) => storage.withStorageLock(fn, lOpts)
          : async (fn) => {
              if (typeof navigator === 'undefined' || !navigator.locks || typeof navigator.locks.request !== 'function') {
                const e = new Error('LOCK_UNAVAILABLE');
                e.code = 'LOCK_UNAVAILABLE';
                throw e;
              }
              return await navigator.locks.request(storage ? storage.STORAGE_LOCK_NAME : 'hb_money_storage_v1', fn);
            });

    let _snapshot = null; // 불변(Object.freeze) 최신 커밋 root
    let _opSeq = 0;
    let _queueChain = Promise.resolve();
    let _inFlight = 0;
    let _retryTimer = null;
    let _retryAttempt = 0;
    let _syncIngressPort = null;
    let _readonlySafety = false; // 영구 읽기 전용 안전 격하 (Web Locks 미지원 · 잠금 영구 거부 · 충돌 등)
    let _bootRecoveryNeeded = false;
    let _safetyWarning = '';
    let _verificationState = 'verified'; // 'verified' | 'unverified' (저장본과 메모리 일치 미확인 상태)
    let _unverifiedReason = '';
    let _unverifiedMessage = '';

    // 대기 중인 명령 목록 (opSeq 순 유지 · 접수 즉시 자리표 확보)
    const _pendingOps = []; // [{ opSeq, cmd, pendingMeta, preparePromise, resolveWaiters }]
    const _listeners = new Set();

    function emit(event) {
      for (const fn of Array.from(_listeners)) {
        try { fn(event); } catch (_) {}
      }
    }

    function setCommittedSnapshot(root) {
      _snapshot = root ? deepFreeze(clone(root)) : null;
      return _snapshot;
    }

    function discardPendingBefore(cutoffOpSeq) {
      const removed = [];
      for (let i = _pendingOps.length - 1; i >= 0; i--) {
        if (_pendingOps[i].opSeq < cutoffOpSeq) {
          const item = _pendingOps.splice(i, 1)[0];
          removed.push(item);
          for (const r of item.resolveWaiters) {
            try { r({ ok: false, discarded: true, reason: 'superseded_by_barrier' }); } catch (_) {}
          }
        }
      }
      return removed;
    }

    function cancelRetryTimer() {
      if (_retryTimer) {
        clearTimeout(_retryTimer);
        _retryTimer = null;
      }
    }

    function isUnverified() {
      return _verificationState === 'unverified';
    }

    function enterUnverifiedState(reason, detailMsg, opts) {
      const uOpts = opts || {};
      const nextReason = (typeof reason === 'string' && reason) ? reason : 'storage_unverified';
      const nextMsg = (typeof detailMsg === 'string' && detailMsg)
        ? detailMsg
        : (_unverifiedMessage || DEFAULT_UNVERIFIED_MSG);
      const prevUnverified = _verificationState === 'unverified';
      const prevPerm = _readonlySafety;
      const upgradingPermanent = uOpts.permanent === true && !prevPerm;
      if (prevUnverified && !upgradingPermanent) {
        cancelRetryTimer();
        return { state: _verificationState, reason: _unverifiedReason, message: _unverifiedMessage };
      }
      const changed = !prevUnverified || _unverifiedReason !== nextReason || _unverifiedMessage !== nextMsg || upgradingPermanent;
      _verificationState = 'unverified';
      _unverifiedReason = nextReason;
      _unverifiedMessage = nextMsg;
      if (uOpts.permanent === true) {
        _readonlySafety = true;
        if (nextMsg) _safetyWarning = nextMsg;
      }
      cancelRetryTimer();
      if (changed) {
        emit({
          type: 'verification_state_changed',
          state: 'unverified',
          unverified: true,
          reason: _unverifiedReason,
          message: _unverifiedMessage,
          permanent: _readonlySafety
        });
        emit({
          type: 'safety_degraded',
          reason: _unverifiedReason,
          warning: _unverifiedMessage,
          unverified: true,
          recoverable: !_readonlySafety
        });
      }
      return { state: _verificationState, reason: _unverifiedReason, message: _unverifiedMessage };
    }

    function clearUnverifiedState(reason) {
      if (_verificationState !== 'unverified') return false;
      if (_readonlySafety && _unverifiedReason === 'ambiguous_conflict') {
        return false;
      }
      _verificationState = 'verified';
      _unverifiedReason = '';
      _unverifiedMessage = '';
      emit({
        type: 'verification_state_changed',
        state: 'verified',
        unverified: false,
        reason: reason || 'storage_verified',
        permanent: _readonlySafety
      });
      return true;
    }

    function enterReadonlySafety(warning, reason) {
      const nextWarn = (typeof warning === 'string' && warning) ? warning : (_safetyWarning || '저장 안전을 위해 읽기 전용 모드로 전환했어요');
      const changed = !_readonlySafety || _safetyWarning !== nextWarn;
      _readonlySafety = true;
      _safetyWarning = nextWarn;
      cancelRetryTimer();
      if (changed) {
        emit({
          type: 'safety_degraded',
          reason: reason || 'readonly_safety',
          warning: _safetyWarning,
          unverified: isUnverified(),
          recoverable: false
        });
      }
    }

    // 6차 수정 단일 규칙: 화면·메모리 갱신에 쓰이는 모든 저장본 읽기(부팅/이전/재동기화/재읽기/동기화/시세 확인)는
    // 이 함수(readRootForDisplay) 하나만 거치며, 실패·미완료·잠금시간초과·예외 시 반드시 enterUnverifiedState를 부른다.
    async function readRootForDisplay(readOpts) {
      const rOpts = readOpts || {};
      const mode = rOpts.mode || 'root'; // 'root' | 'boot_migrate' | 'auto_migrate_if_needed'
      const includePending = Boolean(rOpts.includePending);
      const useLock = Boolean(rOpts.useLock);
      const hasExplicitDeadline = Number.isFinite(rOpts.deadlineAt) || (Number(rOpts.timeoutMs) > 0);
      const deadlineAt = Number.isFinite(rOpts.deadlineAt)
        ? Number(rOpts.deadlineAt)
        : (Date.now() + ((Number(rOpts.timeoutMs) > 0) ? Number(rOpts.timeoutMs) : idbReadTimeoutMs));
      const lockOpts = hasExplicitDeadline ? { deadlineAt } : undefined;
      const reason = (typeof rOpts.reason === 'string' && rOpts.reason) ? rOpts.reason : 'storage_read_failed';
      const pendingReason = (typeof rOpts.pendingReason === 'string' && rOpts.pendingReason) ? rOpts.pendingReason : reason;

      const failDisplayRead = (code, extra) => {
        const errCode = (typeof code === 'string' && code) ? code : 'READ_FAILED';
        const ex = extra || {};
        if (ex.mixedBlocked) {
          return Object.assign({
            ok: false,
            code: 'MIXED_VERSION_BLOCKED',
            mixedBlocked: true,
            exists: false,
            root: null,
            pendingCodes: []
          }, ex);
        }
        if (ex.unsupported) {
          enterReadonlySafety(ex.warning || _safetyWarning, 'unsupported');
          return Object.assign({
            ok: false,
            code: 'unsupported',
            unsupported: true,
            exists: false,
            root: null,
            pendingCodes: []
          }, ex);
        }
        const uvReason = ex.reason || reason;
        const uvMsg = ex.warning || DEFAULT_UNVERIFIED_MSG;
        enterUnverifiedState(uvReason, uvMsg, ex.permanent ? { permanent: true } : undefined);
        return Object.assign({
          ok: false,
          code: errCode,
          exists: false,
          root: null,
          pendingCodes: [],
          unverified: true,
          reason: uvReason
        }, ex);
      };

      if (!storage || typeof storage.readRoot !== 'function') {
        return failDisplayRead('NO_STORAGE');
      }
      if (!rOpts.skipMixedStateCheck && typeof storage.getMixedVersionState === 'function' && storage.getMixedVersionState().blocked) {
        return failDisplayRead('MIXED_VERSION_BLOCKED', { mixedBlocked: true });
      }

      const executeRead = async () => {
        if (typeof rOpts.shouldDeferLocked === 'function' && rOpts.shouldDeferLocked()) {
          return { ok: false, deferred: true, code: 'LOCAL_SAVE_PENDING', exists: false, root: null, pendingCodes: [] };
        }
        if (deadlineAt <= Date.now()) {
          return failDisplayRead('IDB_TIMEOUT', { timedOut: true });
        }

        const ioOpts = { deadlineAt };
        const pendIoOpts = hasExplicitDeadline ? { deadlineAt } : { deadlineAt: Date.now() + postCommitAuxTimeoutMs };
        let migration = null;

        const needMigrate = (mode === 'boot_migrate') || (mode === 'auto_migrate_if_needed' && _bootRecoveryNeeded);
        if (needMigrate && typeof storage.migrateLegacyToV2 === 'function') {
          let mig;
          try {
            const migParams = Object.assign({}, rOpts.initOpts || {}, {
              deadlineAt
            });
            if (typeof rOpts.readOnlyMigration === 'boolean') {
              migParams.readOnly = rOpts.readOnlyMigration;
            } else if (mode === 'auto_migrate_if_needed') {
              migParams.skipMixedProbe = false;
              migParams.readOnly = _readonlySafety;
            }
            mig = await storage.migrateLegacyToV2(migParams);
          } catch (migErr) {
            _bootRecoveryNeeded = true;
            const errCode = extractErrCode(migErr, 'BOOT_RECOVERY_FAILED');
            return failDisplayRead(errCode, {
              migration: { status: 'deferred_read_error', readonly: true, errorCode: errCode },
              errorMessage: String((migErr && migErr.message) || migErr)
            });
          }
          if (!mig || typeof mig !== 'object') {
            _bootRecoveryNeeded = true;
            return failDisplayRead('BOOT_RECOVERY_FAILED', {
              migration: { status: 'deferred_read_error', readonly: true, errorCode: 'INIT_FAILED' }
            });
          }
          if (mig.status === 'ambiguous_conflict') {
            return failDisplayRead('ambiguous_conflict', {
              reason: 'ambiguous_conflict',
              warning: mig.warning || DEFAULT_UNVERIFIED_MSG,
              permanent: true,
              migration: mig
            });
          }
          if (mig.status === 'unsupported') {
            return failDisplayRead('unsupported', {
              unsupported: true,
              warning: mig.warning || _safetyWarning,
              migration: mig
            });
          }
          if (mig.status === 'mixed_version_blocked') {
            _bootRecoveryNeeded = true;
            if (mig.warning && !_safetyWarning) _safetyWarning = mig.warning;
            return failDisplayRead('MIXED_VERSION_BLOCKED', {
              mixedBlocked: true,
              reason: mig.reason,
              migration: mig
            });
          }
          if (mig.status === 'deferred_read_error' || mig.status === 'read_failed' || mig.status === 'migration_write_failed') {
            _bootRecoveryNeeded = true;
            return failDisplayRead(mig.errorCode || 'READ_FAILED', { migration: mig });
          }
          if (mig.status !== 'already_v2' && mig.status !== 'migrated' && mig.status !== 'fresh_empty') {
            _bootRecoveryNeeded = true;
            return failDisplayRead('INVALID_MIGRATION_RESULT', { migration: mig });
          }
          migration = mig;
          _bootRecoveryNeeded = false;

          if (mode === 'boot_migrate') {
            let pendingCodes = [];
            if (includePending && typeof storage.readPendingUnconfirmStrict === 'function') {
              let pRes;
              try {
                pRes = await storage.readPendingUnconfirmStrict(pendIoOpts);
              } catch (pendErr) {
                return failDisplayRead(extractErrCode(pendErr, 'PENDING_READ_FAILED'), {
                  reason: pendingReason,
                  pendingReadFailed: true,
                  migration,
                  root: mig.root || null,
                  exists: Boolean(mig.root),
                  errorMessage: String((pendErr && pendErr.message) || pendErr)
                });
              }
              if (!pRes || typeof pRes !== 'object' || pRes.readFailed === true || pRes.ok === false || !Array.isArray(pRes.codes)) {
                return failDisplayRead((pRes && pRes.timedOut) ? 'PENDING_READ_TIMEOUT' : 'PENDING_READ_FAILED', {
                  reason: pendingReason,
                  pendingReadFailed: true,
                  timedOut: Boolean(pRes && pRes.timedOut),
                  migration,
                  root: mig.root || null,
                  exists: Boolean(mig.root)
                });
              }
              pendingCodes = pRes.codes.slice();
            }
            const okRes = {
              ok: true,
              exists: Boolean(mig.root),
              root: mig.root || null,
              pendingCodes,
              pendingReadFailed: false,
              migration
            };
            if (typeof rOpts.onReadSuccessLocked === 'function') {
              return { ok: true, result: rOpts.onReadSuccessLocked(okRes), readRes: okRes };
            }
            return okRes;
          }
        }

        const wantPending = Boolean(includePending && typeof storage.readPendingUnconfirmStrict === 'function');
        let readRes;
        let pendingRes = null;
        try {
          if (wantPending) {
            [readRes, pendingRes] = await Promise.all([
              storage.readRoot(ioOpts),
              storage.readPendingUnconfirmStrict(pendIoOpts)
            ]);
          } else {
            readRes = await storage.readRoot(ioOpts);
          }
        } catch (dispReadErr) {
          return failDisplayRead(extractErrCode(dispReadErr, 'READ_FAILED'), {
            errorMessage: String((dispReadErr && dispReadErr.message) || dispReadErr)
          });
        }
        if (!readRes || typeof readRes !== 'object' || readRes.ok !== true) {
          const readCode = (readRes && readRes.errorCode) ? readRes.errorCode : 'READ_FAILED';
          return failDisplayRead(readCode, { timedOut: readCode === 'IDB_TIMEOUT' });
        }
        if (typeof readRes.exists !== 'boolean' || (readRes.exists && (!readRes.root || typeof readRes.root !== 'object'))) {
          return failDisplayRead('INCOMPLETE_ROOT_RESULT');
        }
        let pendingCodes = [];
        if (wantPending) {
          if (!pendingRes || typeof pendingRes !== 'object' || pendingRes.readFailed === true || pendingRes.ok === false || !Array.isArray(pendingRes.codes)) {
            return failDisplayRead((pendingRes && pendingRes.timedOut) ? 'PENDING_READ_TIMEOUT' : 'PENDING_READ_FAILED', {
              reason: pendingReason,
              pendingReadFailed: true,
              timedOut: Boolean(pendingRes && pendingRes.timedOut)
            });
          }
          pendingCodes = pendingRes.codes.slice();
        }
        const okRes = {
          ok: true,
          exists: Boolean(readRes.exists && readRes.root),
          root: (readRes.exists && readRes.root) ? readRes.root : null,
          pendingCodes,
          pendingReadFailed: false,
          migration
        };
        if (typeof rOpts.onReadSuccessLocked === 'function') {
          return { ok: true, result: rOpts.onReadSuccessLocked(okRes), readRes: okRes };
        }
        return okRes;
      };

      if (useLock) {
        try {
          return await withLock(executeRead, lockOpts);
        } catch (dispLockErr) {
          const errCode = extractErrCode(dispLockErr, 'LOCK_ERROR');
          if (rOpts.allowBootLockFallback && (errCode === 'LOCK_REJECTED' || errCode === 'LOCK_UNAVAILABLE')) {
            enterReadonlySafety('저장 잠금을 사용할 수 없어 읽기 전용 안전 모드로 열렸어요', 'boot_lock_rejected');
            const fb = await readRootForDisplay({
              mode: 'root',
              useLock: false,
              includePending,
              deadlineAt: Date.now() + idbReadTimeoutMs,
              reason: 'boot_read_failed',
              pendingReason: 'boot_pending_read_failed',
              skipMixedStateCheck: true
            });
            const fbMig = {
              status: 'lock_rejected',
              readonly: true,
              warning: _safetyWarning,
              root: fb.ok ? fb.root : null,
              readFailed: !fb.ok
            };
            return {
              ok: fb.ok,
              code: fb.ok ? '' : fb.code,
              exists: fb.ok ? fb.exists : false,
              root: fb.ok ? fb.root : null,
              pendingCodes: fb.ok ? fb.pendingCodes : [],
              pendingReadFailed: Boolean(fb.pendingReadFailed),
              migration: fbMig,
              lockRejectedFallback: true,
              unverified: !fb.ok
            };
          }
          if (mode === 'boot_migrate') _bootRecoveryNeeded = true;
          return failDisplayRead(errCode, {
            lockFailed: true,
            timedOut: errCode === 'LOCK_TIMEOUT',
            permanent: errCode === 'LOCK_UNAVAILABLE',
            migration: mode === 'boot_migrate' ? { status: 'deferred_read_error', readonly: true, errorCode: errCode } : null,
            errorMessage: String((dispLockErr && dispLockErr.message) || errCode)
          });
        }
      }
      try {
        return await executeRead();
      } catch (dispOuterErr) {
        if (mode === 'boot_migrate') _bootRecoveryNeeded = true;
        return failDisplayRead(extractErrCode(dispOuterErr, 'READ_FAILED'), {
          errorMessage: String((dispOuterErr && dispOuterErr.message) || dispOuterErr)
        });
      }
    }

    function scheduleRetry(lastRes) {
      const lastCode = lastRes && typeof lastRes.code === 'string' ? lastRes.code : '';
      if (_pendingOps.length === 0) {
        cancelRetryTimer();
        _retryAttempt = 0;
        return;
      }
      if (_retryAttempt >= RETRY_DELAYS_MS.length) {
        cancelRetryTimer();
        if (lastCode === 'LOCK_REJECTED' || lastCode === 'LOCK_UNAVAILABLE') {
          enterReadonlySafety('저장 잠금이 계속 거부되어 읽기 전용 안전 모드로 전환했어요 · 새로고침해 주세요', 'lock_rejected_exhausted');
        }
        emit({
          type: 'save_failed_final',
          code: lastCode,
          pendingCount: _pendingOps.length,
          message: lastCode === 'LOCK_REJECTED'
            ? '저장 잠금이 거부되어 저장하지 못했어요 · 읽기 전용 안전 모드로 전환했어요'
            : '저장에 실패했어요 · 데이터는 대기 중이니 다시 시도해 주세요'
        });
        return;
      }
      const delay = RETRY_DELAYS_MS[_retryAttempt++];
      cancelRetryTimer();
      emit({
        type: 'save_retrying',
        code: lastCode,
        attempt: _retryAttempt,
        pendingCount: _pendingOps.length
      });
      _retryTimer = setTimeout(() => {
        _retryTimer = null;
        flushPending().catch(err => {
          emit({ type: 'queue_error', code: extractErrCode(err), errorMessage: String((err && err.message) || err) });
        });
      }, delay);
    }

    // 원칙 3: 보조 기록(해제 대기 Cache)의 마감 대기 — 마감 초과 시 AbortController.abort()와
    // cancelPendingUnconfirm(opId 등록·메모리/세션 정리)을 즉시 전달해 늦은 완료가 저장본 판정에 영향 주지 않게 한다.
    function awaitPreparePromiseWithCancel(entry, timeoutMs) {
      const code = entry.cmd && entry.cmd.code ? entry.cmd.code : '';
      const opId = entry.pendingMeta ? entry.pendingMeta.opId : '';
      const generation = entry.pendingMeta ? entry.pendingMeta.generation : -1;
      const ac = entry.prepareAbortController || null;
      const deadlineAt = Number.isFinite(entry.prepareDeadlineAt)
        ? Number(entry.prepareDeadlineAt)
        : (Date.now() + ((Number(timeoutMs) > 0) ? Number(timeoutMs) : pendingPrepareTimeoutMs));
      const remainingMs = Math.max(0, deadlineAt - Date.now());
      return new Promise((resolve, reject) => {
        let settled = false;
        const onExpire = () => {
          if (settled) return;
          settled = true;
          if (ac) { try { ac.abort(); } catch (_) {} }
          if (storage && typeof storage.cancelPendingUnconfirm === 'function' && code && !(entry.pendingMeta && entry.pendingMeta.cancelCalled)) {
            if (entry.pendingMeta) entry.pendingMeta.cancelCalled = true;
            try { storage.cancelPendingUnconfirm(code, { opId, generation }); } catch (_) {}
          }
          const e = new Error('PENDING_PREPARE_TIMEOUT');
          e.code = 'PENDING_PREPARE_TIMEOUT';
          reject(e);
        };
        if (remainingMs <= 0) {
          onExpire();
          return;
        }
        const timer = setTimeout(onExpire, remainingMs);
        Promise.resolve(entry.preparePromise).then(
          val => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(val);
          },
          err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        );
      });
    }

    async function awaitPrepareWithTimeout(entry) {
      if (!entry || !entry.preparePromise) return { ok: true, timedOut: false, lockFailed: false };
      if (entry.pendingMeta && entry.pendingMeta.prepared) {
        return {
          ok: !entry.pendingMeta.timedOut && !entry.pendingMeta.lockFailed,
          timedOut: Boolean(entry.pendingMeta.timedOut),
          lockFailed: Boolean(entry.pendingMeta.lockFailed),
          code: entry.pendingMeta.code || '',
          warning: entry.pendingMeta.warning || ''
        };
      }
      const code = entry.cmd && entry.cmd.code ? entry.cmd.code : '';
      const opId = entry.pendingMeta ? entry.pendingMeta.opId : '';
      const generation = entry.pendingMeta ? entry.pendingMeta.generation : -1;
      try {
        const pRes = await awaitPreparePromiseWithCancel(entry, pendingPrepareTimeoutMs);
        const timedOut = Boolean((pRes && pRes.timedOut) || (entry.pendingMeta && entry.pendingMeta.timedOut));
        const lockFailed = Boolean((pRes && pRes.lockFailed) || (entry.pendingMeta && entry.pendingMeta.lockFailed));
        if (timedOut || lockFailed) {
          if (entry.pendingMeta) {
            entry.pendingMeta.timedOut = timedOut;
            entry.pendingMeta.lockFailed = lockFailed;
            entry.pendingMeta.prepared = true;
            entry.pendingMeta.durableOk = false;
            entry.pendingMeta.code = (pRes && pRes.code) || (timedOut ? 'PENDING_PREPARE_TIMEOUT' : 'LOCK_REJECTED');
          }
          if (storage && typeof storage.cancelPendingUnconfirm === 'function' && code && !(entry.pendingMeta && entry.pendingMeta.cancelCalled)) {
            if (entry.pendingMeta) entry.pendingMeta.cancelCalled = true;
            try { storage.cancelPendingUnconfirm(code, { opId, generation }); } catch (_) {}
          }
          const msg = timedOut
            ? '해제 대기 기록이 제한 시간 내에 끝나지 않아 요청을 취소했어요 · 다시 시도해 주세요'
            : '해제 대기 잠금을 얻지 못해 요청을 취소했어요 · 다시 시도해 주세요';
          if (timedOut) {
            emit({ type: 'pending_prepare_timeout', code, opId, generation, timeoutMs: pendingPrepareTimeoutMs, message: msg });
          }
          return {
            ok: false,
            timedOut,
            lockFailed,
            code: timedOut ? 'PENDING_PREPARE_TIMEOUT' : ((pRes && pRes.code) || 'LOCK_REJECTED'),
            warning: msg
          };
        }
        return { ok: true, timedOut: false, lockFailed: false };
      } catch (err) {
        const errCode = extractErrCode(err, 'PENDING_PREPARE_TIMEOUT');
        const timedOut = errCode === 'PENDING_PREPARE_TIMEOUT' || errCode === 'PENDING_IO_TIMEOUT' || errCode === 'LOCK_TIMEOUT';
        if (entry.pendingMeta) {
          entry.pendingMeta.timedOut = timedOut;
          entry.pendingMeta.prepared = true;
          entry.pendingMeta.durableOk = false;
          entry.pendingMeta.code = timedOut ? 'PENDING_PREPARE_TIMEOUT' : errCode;
        }
        if (storage && typeof storage.cancelPendingUnconfirm === 'function' && code && !(entry.pendingMeta && entry.pendingMeta.cancelCalled)) {
          if (entry.pendingMeta) entry.pendingMeta.cancelCalled = true;
          try { storage.cancelPendingUnconfirm(code, { opId, generation }); } catch (_) {}
        }
        const msg = '해제 대기 기록이 제한 시간 내에 끝나지 않아 요청을 취소했어요 · 다시 시도해 주세요';
        emit({ type: 'pending_prepare_timeout', code, opId, generation, timeoutMs: pendingPrepareTimeoutMs, message: msg });
        return {
          ok: false,
          timedOut: true,
          lockFailed: false,
          code: 'PENDING_PREPARE_TIMEOUT',
          warning: msg
        };
      }
    }

    function rejectDependentOpsAfterPendingFailure(failedCode, failedOpSeq, reasonCode) {
      const target = normCodeSimple(failedCode);
      if (!target) return 0;
      let rejectedCount = 0;
      const depWarning = '앞선 종목 해제 대기 기록이 완료되지 않아 같은 종목 요청을 취소했어요 · 다시 시도해 주세요';
      for (let i = _pendingOps.length - 1; i >= 0; i--) {
        const q = _pendingOps[i];
        if (!q || !q.cmd || q.opSeq <= failedOpSeq) continue;
        const cType = q.cmd.type;
        if (cType === reducer.COMMAND_TYPES.SET_CONFIRM && normCodeSimple(q.cmd.code) === target) {
          _pendingOps.splice(i, 1);
          rejectedCount++;
          const depRes = { ok: false, retryable: false, code: reasonCode, relatedCode: target, warning: depWarning };
          const ws = q.resolveWaiters.splice(0, q.resolveWaiters.length);
          for (const r of ws) { try { r(depRes); } catch (_) {} }
          emit({ type: 'rejected', res: depRes, cmd: q.cmd, opSeq: q.opSeq });
          continue;
        }
        if (cType === reducer.COMMAND_TYPES.PATCH_FIELDS && Array.isArray(q.cmd.changes)) {
          const touchesCode = q.cmd.changes.some(ch => ch && typeof ch.path === 'string' && ch.path.startsWith('confirmedCodes.') && normCodeSimple(ch.path.slice('confirmedCodes.'.length)) === target);
          if (touchesCode) {
            _pendingOps.splice(i, 1);
            rejectedCount++;
            const depRes = { ok: false, retryable: false, code: reasonCode, relatedCode: target, warning: depWarning };
            const ws = q.resolveWaiters.splice(0, q.resolveWaiters.length);
            for (const r of ws) { try { r(depRes); } catch (_) {} }
            emit({ type: 'rejected', res: depRes, cmd: q.cmd, opSeq: q.opSeq });
            continue;
          }
        }
        if (cType === reducer.COMMAND_TYPES.PATCH_QUOTES && Array.isArray(q.cmd.itemQuotes)) {
          const beforeLen = q.cmd.itemQuotes.length;
          q.cmd.itemQuotes = q.cmd.itemQuotes.filter(pq => !pq || normCodeSimple(pq.code) !== target);
          const hasSkdFields = Boolean(q.cmd.skdFields && typeof q.cmd.skdFields === 'object' && Object.keys(q.cmd.skdFields).length > 0);
          if (q.cmd.itemQuotes.length !== beforeLen && q.cmd.itemQuotes.length === 0 && !hasSkdFields) {
            _pendingOps.splice(i, 1);
            rejectedCount++;
            const depRes = { ok: false, discarded: true, retryable: false, code: reasonCode, relatedCode: target, warning: depWarning };
            const ws = q.resolveWaiters.splice(0, q.resolveWaiters.length);
            for (const r of ws) { try { r(depRes); } catch (_) {} }
            emit({ type: 'discarded', res: depRes, cmd: q.cmd, opSeq: q.opSeq });
          }
        }
      }
      return rejectedCount;
    }

    async function executeSingleEntry(entry, execOpts) {
      try {
        if (!entry || !entry.cmd || typeof entry.cmd.type !== 'string') {
          return { ok: false, retryable: false, code: 'INVALID_COMMAND' };
        }
        const cmd = entry.cmd;
        const isPendingFlush = Boolean((execOpts && execOpts.isPendingFlush) || entry.attempts > 0);
        const isBarrier = cmd.type === reducer.COMMAND_TYPES.REPLACE_STATE || cmd.type === reducer.COMMAND_TYPES.RESET_STATE;
        entry.attempts = (entry.attempts || 0) + 1;

        // 접수 시 확보한 고정 자리표 안에서 보조 기록(예: 해제 대기 지속 기록)의 완료를 제한 시간 내에서 기다린다.
        // 이 대기가 끝나기 전에는 뒤 명령이 큐에서 실행·커밋되지 않는다.
        if (entry.preparePromise) {
          const prep = await awaitPrepareWithTimeout(entry);
          if (!prep.ok) {
            if (prep.code === 'LOCK_UNAVAILABLE') {
              enterReadonlySafety('저장 잠금(Web Locks)을 사용할 수 없어 읽기 전용 안전 모드로 전환했어요', 'pending_lock_unavailable');
            }
            return {
              ok: false,
              retryable: false,
              timedOut: Boolean(prep.timedOut),
              lockFailed: Boolean(prep.lockFailed),
              code: prep.code || 'PENDING_PREPARE_TIMEOUT',
              pendingDurableOk: false,
              warning: prep.warning || '',
              failedUnconfirmCode: cmd.code || ''
            };
          }
        }

        // 복원/초기화는 자기보다 먼저 접수된(opSeq <) 대기 명령만 폐기하고 후행 명령(opSeq >)은 절대 지우지 않는다.
        if (isBarrier) {
          const removedBefore = discardPendingBefore(entry.opSeq);
          for (const rem of removedBefore) {
            if (rem && rem.preparePromise) {
              await awaitPrepareWithTimeout(rem);
            }
          }
        }

        if (isUnverified()) {
          return { ok: false, retryable: false, code: 'UNVERIFIED_STORAGE_STATE', warning: _unverifiedMessage || DEFAULT_UNVERIFIED_MSG };
        }
        if (_readonlySafety) {
          return { ok: false, retryable: false, code: 'READONLY_SAFETY_MODE', warning: _safetyWarning };
        }
        if (!isWriterAllowed(cmd, { isPendingFlush })) {
          return { ok: false, retryable: false, code: 'NOT_WRITER_TAB' };
        }

        const mixed = storage && typeof storage.getMixedVersionState === 'function'
          ? storage.getMixedVersionState()
          : { blocked: false };
        if (mixed && mixed.blocked) {
          return { ok: false, retryable: false, code: 'MIXED_VERSION_BLOCKED', reason: mixed.reason };
        }

        const runLocked = async () => {
          // 원칙 1: 저장본(IDB)이 유일한 기준.
          // 쓰기 결과가 실패·시간초과·예외이거나 불확실하면 잠금을 쥔 채 저장본을 다시 읽어
          // 메모리·화면을 저장본과 맞춘 뒤에만 잠금을 푼다.
          const syncMemoryToStorageRootLocked = (dbRoot, reason, committedOwnWrite) => {
            if (!dbRoot || typeof dbRoot !== 'object') return { changed: false, snap: _snapshot };
            const changed = !rootsEqualForReconcile(_snapshot, dbRoot);
            const snap = changed ? setCommittedSnapshot(dbRoot) : _snapshot;
            if (changed || committedOwnWrite) {
              emit({
                type: 'reconciled_from_storage',
                root: snap,
                changed: Boolean(changed || committedOwnWrite),
                committedOwnWrite: Boolean(committedOwnWrite),
                reason: reason || 'reconcile'
              });
            }
            return { changed, snap };
          };

          const reconcileSnapshotFromStorageLocked = async (rCtx) => {
            const expectedNextRoot = rCtx && rCtx.expectedNextRoot ? rCtx.expectedNextRoot : null;
            const commitAttempted = Boolean(rCtx && rCtx.commitAttempted);
            const failureCode = (rCtx && rCtx.failureCode) || 'COMMIT_FAILED';

            const freshRead = await readRootForDisplay({
              mode: 'root',
              useLock: false,
              includePending: false,
              deadlineAt: Date.now() + idbReadTimeoutMs,
              reason: 'uncertain_write_reconcile_failed'
            });

            if (!freshRead.ok) {
              return { status: 'uncertain_degraded', errorCode: freshRead.code || 'READ_FAILED' };
            }

            if (!freshRead.exists || !freshRead.root) {
              return { status: 'confirmed_empty', root: null };
            }

            const dbRoot = freshRead.root;
            if (commitAttempted && expectedNextRoot && rootsEqualForReconcile(dbRoot, expectedNextRoot)) {
              const { snap } = syncMemoryToStorageRootLocked(dbRoot, failureCode, true);
              return { status: 'committed_in_storage', root: snap };
            }

            const { changed, snap } = syncMemoryToStorageRootLocked(dbRoot, failureCode, false);
            return { status: changed ? 'synced_other_root' : 'confirmed_unchanged', root: snap };
          };

          // 0) 부팅 시 일시 읽기 실패가 있었다면 쓰기 전에 이전을 먼저 완료해 빈 상태 덮어쓰기를 원천 차단한다.
          if (_bootRecoveryNeeded && typeof storage.migrateLegacyToV2 === 'function') {
            const recRes = await readRootForDisplay({
              mode: 'boot_migrate',
              useLock: false,
              includePending: false,
              initOpts: { skipMixedProbe: false },
              deadlineAt: Date.now() + idbWriteTimeoutMs,
              reason: 'boot_recovery_failed'
            });
            if (!recRes.ok) {
              if (recRes.mixedBlocked) {
                return { ok: false, retryable: false, code: 'MIXED_VERSION_BLOCKED', reason: recRes.reason };
              }
              if (recRes.unsupported) {
                return { ok: false, retryable: false, code: 'unsupported', warning: _safetyWarning };
              }
              return {
                ok: false,
                retryable: false,
                unverified: Boolean(recRes.unverified),
                code: recRes.code || 'BOOT_RECOVERY_FAILED',
                warning: _unverifiedMessage || _safetyWarning
              };
            }
            if (recRes.root) setCommittedSnapshot(recRes.root);
          }

          // 1) 잠금 안에서 최신 root 읽기 (공통 마감 deadlineAt 전달 · 바깥 Promise.race 제거)
          let readRes;
          try {
            readRes = await storage.readRoot({ deadlineAt: Date.now() + idbReadTimeoutMs });
          } catch (readErr) {
            return {
              ok: false,
              retryable: true,
              unexpected: true,
              code: extractErrCode(readErr, 'UNEXPECTED_ERROR'),
              errorMessage: String((readErr && readErr.message) || readErr)
            };
          }
          if (!readRes || typeof readRes !== 'object' || readRes.ok !== true || typeof readRes.exists !== 'boolean' || (readRes.exists && (!readRes.root || typeof readRes.root !== 'object'))) {
            const readCode = (readRes && typeof readRes.errorCode === 'string' && readRes.errorCode)
              ? readRes.errorCode
              : (readRes && readRes.ok === true ? 'INCOMPLETE_ROOT_RESULT' : 'READ_FAILED');
            const nonRetryableRead = readCode === 'CORRUPT_ROOT' || readCode === 'VERSION_CHANGED' || readCode === 'MIXED_VERSION_BLOCKED' || readCode === 'IDB_UNSUPPORTED';
            return { ok: false, retryable: !nonRetryableRead, code: readCode };
          }

          let pendingRes;
          try {
            pendingRes = await storage.readPendingUnconfirmStrict({ deadlineAt: Date.now() + postCommitAuxTimeoutMs });
          } catch (pendErr) {
            return {
              ok: false,
              retryable: true,
              unexpected: true,
              code: extractErrCode(pendErr, 'PENDING_READ_FAILED'),
              errorMessage: String((pendErr && pendErr.message) || pendErr)
            };
          }
          if (!pendingRes || typeof pendingRes !== 'object' || pendingRes.readFailed === true || pendingRes.ok === false || !Array.isArray(pendingRes.codes)) {
            return { ok: false, retryable: true, code: (pendingRes && pendingRes.timedOut) ? 'PENDING_READ_TIMEOUT' : 'PENDING_READ_FAILED' };
          }

          const latestRoot = readRes.exists
            ? readRes.root
            : reducer.createEmptyRoot(getDefaultSnapshot());

          // 2) 순수 Reducer 적용 (동기 예외·비정상 반환 포착 → 비재시도 거부, 저장본/메모리 일치 유지)
          let red;
          try {
            red = reducer.reduce(latestRoot, cmd, {
              nowIso: new Date().toISOString(),
              pendingUnconfirmCodes: pendingRes.codes,
              defaultStateSnapshot: getDefaultSnapshot(),
              allowSyncIngress: Boolean(_syncIngressPort),
              mergeSkd: opts.mergeSkd,
              buildImportedStateDraft: opts.buildImportedStateDraft,
              buildIngressDraft: opts.buildIngressDraft
            });
          } catch (redErr) {
            if (readRes.exists && readRes.root) syncMemoryToStorageRootLocked(readRes.root, 'REDUCER_EXCEPTION', false);
            return {
              ok: false,
              retryable: false,
              code: 'REDUCER_EXCEPTION',
              errorMessage: String((redErr && redErr.message) || redErr)
            };
          }
          if (!red || typeof red !== 'object' || typeof red.then === 'function') {
            if (readRes.exists && readRes.root) syncMemoryToStorageRootLocked(readRes.root, 'REDUCER_INVALID_RESULT', false);
            return { ok: false, retryable: false, code: 'REDUCER_INVALID_RESULT' };
          }

          if (!red.ok) {
            if (readRes.exists && readRes.root) syncMemoryToStorageRootLocked(readRes.root, red.reason || 'REDUCE_REJECTED', false);
            // 해제 대상 종목이 이미 삭제되고 deviceConfirmed에도 없으면 해당 opId 대기 기록 정리
            if (red.discarded && cmd.type === reducer.COMMAND_TYPES.SET_CONFIRM && (cmd.action === 'unconfirm' || cmd.confirmed === false) && entry.pendingMeta && entry.pendingMeta.opId) {
              try {
                await storage.clearPendingUnconfirmIfMatched(cmd.code, {
                  opId: entry.pendingMeta.opId,
                  generation: entry.pendingMeta.generation,
                  deadlineAt: Date.now() + postCommitAuxTimeoutMs
                });
              } catch (_) {}
            }
            return {
              ok: false,
              discarded: Boolean(red.discarded),
              retryable: false,
              code: red.reason || 'REDUCE_REJECTED',
              meta: red
            };
          }

          // 3) IDB v2 단일 readwrite 트랜잭션 원자 커밋 (root_v2 + aux_v2 보조키 + pending_unconfirm 함께 커밋 또는 함께 취소)
          // 원칙 1·2·4: 한 명령의 모든 저장 변경을 [root_v2, aux_v2] 단일 IDB 트랜잭션으로 묶고,
          // 바깥 Promise.race 없이 작업 전체 공통 마감(deadlineAt)만 전달하며
          // 내부에서 DB 열기·tx.abort()·oncomplete/onabort 확정이 끝날 때까지 잠금을 유지한다.
          const txAuxSet = Array.isArray(cmd.auxSet)
            ? cmd.auxSet.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' && pair[0])
            : [];
          const txAuxDelSet = new Set();
          if (cmd.type === reducer.COMMAND_TYPES.RESET_STATE) {
            txAuxDelSet.add('capture_history');
            txAuxDelSet.add('love_photo');
            txAuxDelSet.add('shared_capture');
          }
          if (Array.isArray(cmd.auxDel)) {
            for (const k of cmd.auxDel) {
              if (typeof k === 'string' && k) txAuxDelSet.add(k);
            }
          }
          const txAuxDel = Array.from(txAuxDelSet);

          // 같은 [root_v2, aux_v2] readwrite 트랜잭션에 함께 묶을 pending_unconfirm 변경 연산
          // - 초기화·전체 복원: 대기 전체 삭제 + root 교체 → 한 트랜잭션
          // - 확인(confirm): 해당 코드 대기 삭제 + root 확인 → 한 트랜잭션 (보상 함수 불필요)
          // - 해제(unconfirm) 완료: root에서 코드 제거 + 그 코드 대기 삭제 → 한 트랜잭션
          let txPendingOp = null;
          if (cmd.type === reducer.COMMAND_TYPES.RESET_STATE) {
            const resetGen = entry.pendingMeta && Number.isInteger(entry.pendingMeta.generation)
              ? entry.pendingMeta.generation
              : entry.opSeq;
            txPendingOp = { type: 'clear_all', maxGeneration: resetGen };
          } else if (cmd.type === reducer.COMMAND_TYPES.REPLACE_STATE) {
            const isFullRestore = !(cmd.preserveDeviceConfirmed === true) && !(red.meta && red.meta.isFullBackup === false);
            if (isFullRestore) {
              const restoreGen = entry.pendingMeta && Number.isInteger(entry.pendingMeta.generation)
                ? entry.pendingMeta.generation
                : entry.opSeq;
              txPendingOp = { type: 'clear_all', maxGeneration: restoreGen };
            }
          } else if (cmd.type === reducer.COMMAND_TYPES.SET_CONFIRM) {
            if (cmd.action === 'unconfirm' || cmd.confirmed === false) {
              txPendingOp = {
                type: 'clear_code',
                code: cmd.code,
                opId: entry.pendingMeta && entry.pendingMeta.opId ? entry.pendingMeta.opId : '',
                generation: entry.pendingMeta && Number.isInteger(entry.pendingMeta.generation) ? entry.pendingMeta.generation : -1
              };
            } else {
              txPendingOp = {
                type: 'clear_code',
                code: cmd.code,
                generation: entry.pendingMeta && Number.isInteger(entry.pendingMeta.generation) ? entry.pendingMeta.generation : entry.opSeq,
                isConfirmCommit: true
              };
            }
          }

          // 구형 Cache 이전이 미완료 상태라면 pending을 바꾸는 root 커밋 전에 이전을 먼저 끝내 차단을 보존한다.
          if (txPendingOp && pendingRes.legacyCacheUnmigrated && typeof storage.migrateLegacyPendingCache === 'function') {
            const migRetry = await storage.migrateLegacyPendingCache({ deadlineAt: Date.now() + postCommitAuxTimeoutMs });
            if (!migRetry || !migRetry.ok) {
              return {
                ok: false,
                retryable: false,
                code: (migRetry && migRetry.errorCode) || 'LEGACY_PENDING_MIGRATION_FAILED',
                warning: '저장하지 못했어요. 다시 시도해 주세요.'
              };
            }
          }

          const commitDeadlineAt = Date.now() + idbWriteTimeoutMs;
          let commitRes = null;
          let commitThrew = false;
          let commitErrMessage = '';
          let commitCode = '';
          let commitOutcome = 'uncertain';
          const commitOpts = {
            expectedPrevRev: readRes.exists && readRes.root ? readRes.root.rev : undefined,
            deadlineAt: commitDeadlineAt
          };
          if (txAuxSet.length > 0) commitOpts.auxSet = txAuxSet;
          if (txAuxDel.length > 0) commitOpts.auxDel = txAuxDel;
          if (txPendingOp) commitOpts.pendingOp = txPendingOp;
          try {
            commitRes = await storage.commitRootAtomic(red.nextRoot, commitOpts);
          } catch (commitErr) {
            commitThrew = true;
            commitCode = extractErrCode(commitErr, 'UNEXPECTED_ERROR');
            commitErrMessage = String((commitErr && commitErr.message) || commitErr);
            commitOutcome = 'uncertain';
          }

          if (commitThrew || !commitRes || typeof commitRes !== 'object' || !commitRes.ok) {
            if (!commitThrew) {
              commitCode = (commitRes && commitRes.code) || 'COMMIT_FAILED';
              const knownNonCommit = commitCode === 'ABORTED' || commitCode === 'QUOTA_EXCEEDED' ||
                commitCode === 'STALE_REV' || commitCode === 'REV_MISMATCH' || commitCode === 'INVALID_ROOT_RECORD' ||
                commitCode === 'CORRUPT_PENDING_PAYLOAD';
              commitOutcome = (commitRes && commitRes.outcome) || (knownNonCommit ? 'aborted' : 'uncertain');
            }
            // 원칙 1: 실패·시간초과·예외 뒤 잠금을 풀기 전에 반드시 저장본(IDB)을 다시 읽어
            // 메모리·화면을 저장본과 일치시킨다. 저장본에 우리 쓰기가 반영돼 있으면 성공으로 수렴한다.
            const rec = await reconcileSnapshotFromStorageLocked({
              expectedNextRoot: red.nextRoot,
              commitAttempted: true,
              commitOutcome,
              failureCode: commitCode
            });
            if (rec.status === 'committed_in_storage' && rec.root) {
              commitRes = {
                ok: true,
                root: rec.root,
                outcome: 'committed',
                reconciledFromStorage: true
              };
            } else {
              if (rec.status === 'uncertain_degraded') {
                return {
                  ok: false,
                  retryable: false,
                  timedOut: commitCode === 'IDB_TIMEOUT',
                  code: commitCode,
                  reconciled: false,
                  unverified: true,
                  warning: _unverifiedMessage || DEFAULT_UNVERIFIED_MSG,
                  pendingDurableOk: entry.pendingMeta ? Boolean(entry.pendingMeta.durableOk) : undefined,
                  pendingWarning: entry.pendingMeta ? entry.pendingMeta.warning : undefined
                };
              }
              const retryable = commitThrew ||
                commitCode === 'STALE_REV' || commitCode === 'REV_MISMATCH' ||
                commitCode === 'ABORTED' || commitCode === 'IDB_ERROR' || commitCode === 'QUOTA_EXCEEDED' ||
                commitCode === 'IDB_TIMEOUT' || commitCode === 'UNEXPECTED_ERROR';
              return {
                ok: false,
                retryable,
                unexpected: commitThrew ? true : undefined,
                timedOut: commitCode === 'IDB_TIMEOUT',
                code: commitCode,
                reconciled: rec.status !== 'reconcile_read_failed_safe',
                reconciledToNewer: rec.status === 'synced_other_root',
                errorMessage: commitThrew ? commitErrMessage : undefined,
                pendingDurableOk: entry.pendingMeta ? Boolean(entry.pendingMeta.durableOk) : undefined,
                pendingWarning: entry.pendingMeta ? entry.pendingMeta.warning : undefined
              };
            }
          }

          // 4) tx.oncomplete(또는 저장본 재확인) 직후 잠금을 쥔 상태에서 동기적으로 스냅샷·메모리를 맞춘다.
          //    IDB aux_v2(보조키 + pending_unconfirm) 변경은 이미 위 단일 readwrite 트랜잭션에서 함께 확정되었다.
          const committedPendingCodes = Array.isArray(commitRes.remainingPendingCodes)
            ? commitRes.remainingPendingCodes.slice()
            : (txPendingOp ? undefined : pendingRes.codes.slice());
          const committedRoot = setCommittedSnapshot(commitRes.root);
          if (!commitRes.reconciledFromStorage) {
            emit({
              type: 'snapshot_committed_locked',
              root: committedRoot,
              pendingCodes: committedPendingCodes,
              cmd: entry.cmd,
              opSeq: entry.opSeq
            });
          }

          return {
            ok: true,
            root: committedRoot,
            pendingCodes: committedPendingCodes,
            meta: red.meta || null,
            committedAfterDeadline: Boolean(commitRes.committedAfterDeadline),
            reconciledFromStorage: Boolean(commitRes.reconciledFromStorage),
            pendingDurableOk: entry.pendingMeta ? Boolean(entry.pendingMeta.durableOk) : undefined
          };
        };

        let res;
        try {
          res = await withLock(runLocked);
        } catch (lockErr) {
          const errCode = extractErrCode(lockErr, 'UNEXPECTED_ERROR');
          if (errCode === 'LOCK_UNAVAILABLE') {
            enterReadonlySafety('저장 잠금(Web Locks)을 사용할 수 없어 읽기 전용 안전 모드로 전환했어요', 'lock_unavailable');
            res = { ok: false, retryable: false, lockFailed: true, code: 'LOCK_UNAVAILABLE', warning: _safetyWarning };
          } else if (errCode === 'LOCK_REJECTED' || errCode === 'LOCK_TIMEOUT' || errCode === 'LOCK_ERROR') {
            res = {
              ok: false,
              retryable: true,
              lockFailed: true,
              timedOut: errCode === 'LOCK_TIMEOUT',
              code: errCode,
              errorMessage: String((lockErr && lockErr.message) || errCode)
            };
          } else {
            res = {
              ok: false,
              retryable: true,
              unexpected: true,
              code: errCode,
              errorMessage: String((lockErr && lockErr.message) || errCode)
            };
          }
        }
        if (!res || typeof res !== 'object') {
          res = { ok: false, retryable: true, code: 'UNEXPECTED_ERROR' };
        }
        if (!res.ok && entry.pendingMeta && res.pendingDurableOk === undefined) {
          res.pendingDurableOk = Boolean(entry.pendingMeta.durableOk);
          res.pendingWarning = entry.pendingMeta.warning;
        }
        return res;
      } catch (outerErr) {
        return {
          ok: false,
          retryable: true,
          unexpected: true,
          code: extractErrCode(outerErr, 'UNEXPECTED_ERROR'),
          errorMessage: String((outerErr && outerErr.message) || outerErr)
        };
      }
    }

    async function drainQueue(drainOpts) {
      const isPendingFlush = Boolean(drainOpts && drainOpts.isPendingFlush);
      if (_pendingOps.length === 0) return { ok: true, processed: 0 };
      if (!isPendingFlush && _retryTimer) {
        const needsImmediateRun = _pendingOps.some(e => e && (
          (Array.isArray(e.resolveWaiters) && e.resolveWaiters.length > 0) ||
          (e.cmd && (e.cmd.type === reducer.COMMAND_TYPES.REPLACE_STATE || e.cmd.type === reducer.COMMAND_TYPES.RESET_STATE))
        ));
        if (!needsImmediateRun) {
          return { ok: false, processed: 0, deferredToRetry: true };
        }
      }
      _inFlight++;
      let processed = 0;
      try {
        while (_pendingOps.length > 0) {
          // 계약 1 핵심: 큐에 배리어(REPLACE_STATE/RESET_STATE)가 접수되어 있으면
          // 그보다 먼저 접수된(opSeq < barrier.opSeq) 선행 대기 명령을 실행하지 않고 먼저 폐기한다.
          const barrierIdx = _pendingOps.findIndex(e =>
            e && e.cmd && (e.cmd.type === reducer.COMMAND_TYPES.REPLACE_STATE || e.cmd.type === reducer.COMMAND_TYPES.RESET_STATE)
          );
          if (barrierIdx > 0) {
            const removed = discardPendingBefore(_pendingOps[barrierIdx].opSeq);
            for (const rem of removed) {
              if (rem && rem.preparePromise) {
                await awaitPrepareWithTimeout(rem);
              }
            }
            continue;
          }

          const entry = _pendingOps[0];
          let res;
          try {
            res = await executeSingleEntry(entry, { isPendingFlush });
          } catch (execErr) {
            res = {
              ok: false,
              retryable: true,
              unexpected: true,
              code: extractErrCode(execErr, 'UNEXPECTED_QUEUE_ERROR'),
              errorMessage: String((execErr && execErr.message) || execErr)
            };
          }
          if (!res || typeof res !== 'object') {
            res = { ok: false, retryable: false, code: 'UNEXPECTED_QUEUE_ERROR' };
          }

          if (res.ok) {
            // 커밋 성공한 entry가 아직 큐 앞에 있으면 제거
            const idx = _pendingOps.indexOf(entry);
            if (idx >= 0) _pendingOps.splice(idx, 1);
            processed++;
            _retryAttempt = 0;
            if (_pendingOps.length === 0) cancelRetryTimer();
            const waiters = entry.resolveWaiters.splice(0, entry.resolveWaiters.length);
            for (const r of waiters) {
              try { r(res); } catch (_) {}
            }
            emit({
              type: 'committed',
              root: res.root,
              pendingCodes: Array.isArray(res.pendingCodes) ? res.pendingCodes : undefined,
              cmd: entry.cmd,
              opSeq: entry.opSeq,
              meta: res.meta || null,
              committedAfterDeadline: Boolean(res.committedAfterDeadline),
              reconciledFromStorage: Boolean(res.reconciledFromStorage)
            });
          } else if (res.discarded || !res.retryable || (entry.cmd && entry.cmd.cancelOnFail)) {
            const idx = _pendingOps.indexOf(entry);
            if (idx >= 0) _pendingOps.splice(idx, 1);
            const waiters = entry.resolveWaiters.splice(0, entry.resolveWaiters.length);
            for (const r of waiters) {
              try { r(res); } catch (_) {}
            }
            emit({ type: res.discarded ? 'discarded' : 'rejected', res, cmd: entry.cmd, opSeq: entry.opSeq });
            // 해제 대기 영구 기록이 미확정(시간 초과/잠금 거부)으로 취소된 경우,
            // 같은 종목을 대상으로 이미 대기 중이던 후행 명령을 무조건 커밋하지 않고 함께 안전 취소한다.
            if (res.failedUnconfirmCode) {
              rejectDependentOpsAfterPendingFailure(res.failedUnconfirmCode, entry.opSeq, 'PREDECESSOR_PENDING_TIMEOUT');
            }
          } else {
            // 실패/abort/QuotaExceeded/잠금거부/예상밖예외: 메모리 확정 금지, 대기열 보존 후 재시도 예약.
            // 단, 이 항목이 실패하는 사이 뒤쪽에 배리어(REPLACE_STATE/RESET_STATE)가 이미 접수됐다면
            // 배리어 및 후행 명령의 Promise를 이 실패로 조기 종료하지 않고 즉시 루프를 계속해 배리어로 선행 폐기한다.
            const nextBarrierIdx = _pendingOps.findIndex(e =>
              e && e.cmd && (e.cmd.type === reducer.COMMAND_TYPES.REPLACE_STATE || e.cmd.type === reducer.COMMAND_TYPES.RESET_STATE)
            );
            if (nextBarrierIdx > 0) {
              const entryWaiters = entry.resolveWaiters.splice(0, entry.resolveWaiters.length);
              for (const r of entryWaiters) {
                try { r(res); } catch (_) {}
              }
              emit({ type: 'commit_failed', res, cmd: entry.cmd, pendingCount: _pendingOps.length });
              continue;
            }
            // 배리어가 없는 상태에서 선행 실패로 큐가 일시 정지할 때는 대기 중인 caller들의 Promise가 교착되지 않도록
            // 실패 결과를 알리고 항목 자체는 _pendingOps에 그대로 보존한다. (단, 후행 cancelOnFail 항목은 재시도 부활을 막기 위해 제거)
            for (let i = _pendingOps.length - 1; i >= 0; i--) {
              const qEntry = _pendingOps[i];
              if (!qEntry) continue;
              if (Array.isArray(qEntry.resolveWaiters) && qEntry.resolveWaiters.length > 0) {
                const waiters = qEntry.resolveWaiters.splice(0, qEntry.resolveWaiters.length);
                for (const r of waiters) {
                  try { r(res); } catch (_) {}
                }
              }
              if (qEntry !== entry && qEntry.cmd && qEntry.cmd.cancelOnFail) {
                _pendingOps.splice(i, 1);
              }
            }
            emit({ type: 'commit_failed', res, cmd: entry.cmd, pendingCount: _pendingOps.length });
            const hasAutoRetryable = _pendingOps.some(e => !(e && e.cmd && e.cmd.noRetry));
            if (hasAutoRetryable && !_retryTimer) {
              scheduleRetry(res);
            }
            return { ok: false, processed, lastResult: res };
          }
        }
        return { ok: true, processed };
      } catch (fatalQueueErr) {
        const fatalRes = {
          ok: false,
          retryable: false,
          code: extractErrCode(fatalQueueErr, 'QUEUE_FATAL_ERROR'),
          errorMessage: String((fatalQueueErr && fatalQueueErr.message) || fatalQueueErr)
        };
        for (const qEntry of _pendingOps) {
          if (!qEntry || !Array.isArray(qEntry.resolveWaiters)) continue;
          const waiters = qEntry.resolveWaiters.splice(0, qEntry.resolveWaiters.length);
          for (const r of waiters) {
            try { r(fatalRes); } catch (_) {}
          }
        }
        emit({ type: 'queue_error', res: fatalRes, pendingCount: _pendingOps.length });
        return { ok: false, processed, lastResult: fatalRes };
      } finally {
        _inFlight = Math.max(0, _inFlight - 1);
      }
    }

    function enqueueRun(fn) {
      const next = _queueChain.then(fn, fn);
      _queueChain = next.then(() => {}, () => {});
      return next;
    }

    function dispatch(cmd) {
      if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
        return Promise.resolve({ ok: false, code: 'INVALID_COMMAND' });
      }
      const opSeq = ++_opSeq;
      const cmdCopy = clone(cmd);
      let pendingMeta = null;
      let preparePromise = null;
      let prepareAbortController = null;
      let prepareDeadlineAt = null;

      // 계약 1·2 직렬화: 명령 접수 즉시 opSeq 순서로 고정된 큐 자리표를 확보하고,
      // 해제 대기 지속 기록(markPendingUnconfirm)의 완료는 그 자리(executeSingleEntry) 안에서 기다린다.
      // 앞 명령이 끝나기 전에는 어떤 뒤 명령(재확인·복원·초기화·시세 반영 등)도 먼저 커밋되지 않는다.
      const allocPendingGen = () => (storage && typeof storage.nextPendingGeneration === 'function')
        ? storage.nextPendingGeneration()
        : opSeq;

      if (cmdCopy.type === reducer.COMMAND_TYPES.SET_CONFIRM) {
        const pGen = allocPendingGen();
        if (cmdCopy.action === 'unconfirm' || cmdCopy.confirmed === false) {
          const opId = cmdCopy.opId || ('unconf_' + pGen + '_' + Math.random().toString(36).slice(2, 6));
          const curMinRev = (_snapshot && Number.isInteger(_snapshot.rev) && _snapshot.rev >= 0) ? (_snapshot.rev + 1) : 1;
          pendingMeta = { opId, generation: pGen, minRev: curMinRev, durableOk: false, warning: '', prepared: false };
          prepareAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
          prepareDeadlineAt = Date.now() + pendingPrepareTimeoutMs;
          const ioDeadlineAt = Date.now() + Math.min(2500, Math.max(500, pendingPrepareTimeoutMs - 200));
          let rawMarkPromise;
          try {
            rawMarkPromise = Promise.resolve(storage.markPendingUnconfirm(cmdCopy.code, {
              opId,
              generation: pGen,
              minRev: curMinRev,
              deadlineAt: ioDeadlineAt,
              signal: prepareAbortController ? prepareAbortController.signal : undefined
            }));
          } catch (syncErr) {
            rawMarkPromise = Promise.reject(syncErr);
          }
          preparePromise = rawMarkPromise.then(
            pRes => {
              const durableOk = Boolean(pRes && pRes.durableOk);
              const timedOut = Boolean(pRes && pRes.timedOut);
              const lockFailed = Boolean(pRes && pRes.lockFailed);
              const warning = (pRes && typeof pRes.warning === 'string') ? pRes.warning : '';
              pendingMeta.durableOk = durableOk;
              pendingMeta.timedOut = timedOut;
              pendingMeta.lockFailed = lockFailed;
              pendingMeta.code = (pRes && typeof pRes.code === 'string') ? pRes.code : '';
              pendingMeta.warning = warning;
              pendingMeta.prepared = true;
              if (!durableOk && !timedOut && !lockFailed && !(pRes && pRes.cancelled)) {
                emit({
                  type: 'pending_unconfirm_durable_failed',
                  code: cmdCopy.code,
                  opId,
                  generation: pGen,
                  warning
                });
              }
              return pRes;
            },
            err => {
              const errCode = extractErrCode(err, 'PENDING_WRITE_ERROR');
              const timedOut = errCode === 'PENDING_IO_TIMEOUT' || errCode === 'LOCK_TIMEOUT';
              const lockFailed = errCode === 'LOCK_REJECTED' || errCode === 'LOCK_TIMEOUT' || errCode === 'LOCK_UNAVAILABLE' || errCode === 'LOCK_ERROR';
              const warning = timedOut
                ? '해제 대기 기록이 제한 시간 내에 끝나지 않았습니다.'
                : '해제 대기 기록을 영구 저장소에 쓰지 못했습니다. 현재 세션에서는 조회를 차단하지만 재시작 후 보호가 보장되지 않을 수 있습니다.';
              pendingMeta.durableOk = false;
              pendingMeta.timedOut = timedOut;
              pendingMeta.lockFailed = lockFailed;
              pendingMeta.code = errCode;
              pendingMeta.warning = warning;
              pendingMeta.prepared = true;
              if (!timedOut && !lockFailed) {
                emit({
                  type: 'pending_unconfirm_durable_failed',
                  code: cmdCopy.code,
                  opId,
                  generation: pGen,
                  warning
                });
              }
              return { ok: false, durableOk: false, timedOut, lockFailed, code: errCode, warning, error: err };
            }
          );
        } else {
          pendingMeta = { generation: pGen };
        }
      } else if (cmdCopy.type === reducer.COMMAND_TYPES.RESET_STATE || cmdCopy.type === reducer.COMMAND_TYPES.REPLACE_STATE) {
        pendingMeta = { generation: allocPendingGen() };
      }

      return new Promise(resolve => {
        if (!_retryTimer && _retryAttempt >= RETRY_DELAYS_MS.length) {
          _retryAttempt = 0;
        }
        const entry = {
          opSeq,
          attempts: 0,
          cmd: cmdCopy,
          pendingMeta,
          preparePromise,
          prepareAbortController,
          prepareDeadlineAt,
          resolveWaiters: [resolve]
        };
        _pendingOps.push(entry);
        enqueueRun(() => drainQueue({ isPendingFlush: false })).catch(err => {
          const fallbackRes = {
            ok: false,
            retryable: false,
            code: extractErrCode(err, 'QUEUE_DISPATCH_ERROR'),
            errorMessage: String((err && err.message) || err)
          };
          const ws = entry.resolveWaiters.splice(0, entry.resolveWaiters.length);
          for (const r of ws) { try { r(fallbackRes); } catch (_) {} }
          emit({ type: 'queue_error', res: fallbackRes, pendingCount: _pendingOps.length });
        });
      });
    }

    async function flushPending() {
      return await enqueueRun(() => drainQueue({ isPendingFlush: true }));
    }

    async function init(initOpts) {
      const env = storage.checkEnvironment();
      if (!env.canWriteSafely) {
        _readonlySafety = true;
        _safetyWarning = env.warning;
      }
      const bootRead = await readRootForDisplay({
        mode: 'boot_migrate',
        useLock: Boolean(env.canWriteSafely),
        allowBootLockFallback: true,
        includePending: true,
        initOpts: initOpts || {},
        readOnlyMigration: !env.canWriteSafely,
        deadlineAt: Date.now() + (env.canWriteSafely ? idbWriteTimeoutMs : idbReadTimeoutMs),
        reason: 'boot_read_failed',
        pendingReason: 'boot_pending_read_failed',
        skipMixedStateCheck: true
      });
      const mig = bootRead.migration || {
        status: bootRead.ok ? (bootRead.exists ? 'already_v2' : 'fresh_empty') : 'deferred_read_error',
        readonly: !env.canWriteSafely || !bootRead.ok,
        root: bootRead.root || null,
        errorCode: bootRead.ok ? undefined : bootRead.code
      };
      if (bootRead.root) {
        _bootRecoveryNeeded = false;
        setCommittedSnapshot(bootRead.root);
      }
      const pendingCodes = Array.isArray(bootRead.pendingCodes) ? bootRead.pendingCodes.slice() : [];
      const pendingReadFailed = Boolean(bootRead.pendingReadFailed);
      emit({ type: 'initialized', migration: mig, env, root: _snapshot, pendingCodes, pendingReadFailed });
      return { migration: mig, env, root: _snapshot, pendingCodes, pendingReadFailed };
    }

    async function reloadFromStorage(reloadOpts) {
      const rOpts = reloadOpts || {};
      const deadlineAt = Number.isFinite(rOpts.deadlineAt)
        ? Number(rOpts.deadlineAt)
        : (Date.now() + idbReadTimeoutMs);
      const wasUnverified = isUnverified();
      const canUseLock = Boolean(!_readonlySafety && (
        typeof opts.withStorageLock === 'function' ||
        (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function')
      ));

      const readRes = await readRootForDisplay({
        mode: 'auto_migrate_if_needed',
        useLock: canUseLock,
        readOnlyMigration: _readonlySafety,
        includePending: false,
        deadlineAt,
        reason: 'reload_read_failed'
      });
      if (!readRes.ok) {
        return {
          ok: false,
          code: readRes.code || 'READ_FAILED',
          reason: readRes.reason,
          unverified: Boolean(readRes.unverified)
        };
      }
      _bootRecoveryNeeded = false;
      if (!readRes.exists || !readRes.root) {
        if (wasUnverified) {
          _snapshot = null;
          clearUnverifiedState('reload_confirmed_empty');
          emit({ type: 'reloaded', root: null, exists: false, recoveredFromUnverified: true });
        }
        return { ok: true, exists: false, root: _snapshot, recovered: wasUnverified };
      }
      if (_snapshot && readRes.root.rev < _snapshot.rev) {
        return { ok: true, ignoredStale: true, root: _snapshot };
      }
      const snap = setCommittedSnapshot(readRes.root);
      if (wasUnverified) clearUnverifiedState('reload_succeeded');
      emit({ type: 'reloaded', root: snap, exists: true, recoveredFromUnverified: wasUnverified });
      return { ok: true, exists: true, root: snap, recovered: wasUnverified };
    }

    async function dispatchAux(auxOpts) {
      const aOpts = auxOpts || {};
      if (isUnverified()) {
        return { ok: false, code: 'UNVERIFIED_STORAGE_STATE', warning: _unverifiedMessage || DEFAULT_UNVERIFIED_MSG };
      }
      if (_readonlySafety) {
        return { ok: false, code: 'READONLY_SAFETY_MODE', warning: _safetyWarning };
      }
      if (!isWriterAllowed({ type: 'AUX_OP', allowDuringHandoff: Boolean(aOpts.allowDuringHandoff) })) {
        return { ok: false, code: 'NOT_WRITER_TAB' };
      }
      return await enqueueRun(async () => {
        try {
          return await withLock(async () => {
            const auxSet = Array.isArray(aOpts.auxSet)
              ? aOpts.auxSet.filter(pair => Array.isArray(pair) && typeof pair[0] === 'string' && pair[0])
              : [];
            const auxDel = Array.isArray(aOpts.auxDel)
              ? aOpts.auxDel.filter(k => typeof k === 'string' && k)
              : [];
            const totalOps = auxSet.length + auxDel.length;
            if (totalOps === 0) return { ok: true };
            const ioOpts = { deadlineAt: Date.now() + idbWriteTimeoutMs };
            if (totalOps > 1 && typeof storage.commitAuxAtomic === 'function') {
              const r = await storage.commitAuxAtomic({ auxSet, auxDel }, ioOpts);
              return (r && r.ok) ? { ok: true } : { ok: false, code: (r && r.code) || 'AUX_FAILED' };
            }
            if (auxSet.length === 1 && auxDel.length === 0 && typeof storage.writeAux === 'function') {
              const r = await storage.writeAux(auxSet[0][0], auxSet[0][1], ioOpts);
              return (r && r.ok) ? { ok: true } : { ok: false, code: (r && r.code) || 'AUX_WRITE_FAILED' };
            }
            if (auxDel.length === 1 && auxSet.length === 0 && typeof storage.deleteAux === 'function') {
              const r = await storage.deleteAux(auxDel[0], ioOpts);
              return (r && r.ok) ? { ok: true } : { ok: false, code: (r && r.code) || 'AUX_DELETE_FAILED' };
            }
            let allOk = true;
            let lastCode = '';
            for (const pair of auxSet) {
              const r = await storage.writeAux(pair[0], pair[1], ioOpts);
              if (!r || !r.ok) { allOk = false; lastCode = (r && r.code) || 'AUX_WRITE_FAILED'; }
            }
            for (const k of auxDel) {
              const r = await storage.deleteAux(k, ioOpts);
              if (!r || !r.ok) { allOk = false; lastCode = (r && r.code) || 'AUX_DELETE_FAILED'; }
            }
            return allOk ? { ok: true } : { ok: false, code: lastCode || 'AUX_FAILED' };
          });
        } catch (err) {
          const errCode = extractErrCode(err, 'AUX_FAILED');
          if (errCode === 'LOCK_UNAVAILABLE') {
            enterReadonlySafety('저장 잠금(Web Locks)을 사용할 수 없어 읽기 전용 안전 모드로 전환했어요', 'aux_lock_unavailable');
          }
          emit({ type: 'aux_failed', code: errCode, errorMessage: String((err && err.message) || errCode) });
          return { ok: false, code: errCode, errorMessage: String((err && err.message) || errCode) };
        }
      });
    }

    function applyExternalRoot(root) {
      if (!root || typeof root !== 'object') return _snapshot;
      _bootRecoveryNeeded = false;
      if (_snapshot && Number.isInteger(root.rev) && Number.isInteger(_snapshot.rev) && root.rev < _snapshot.rev) {
        return _snapshot;
      }
      const snap = setCommittedSnapshot(root);
      if (isUnverified()) {
        clearUnverifiedState('external_root_applied');
      }
      return snap;
    }

    function confirmStorageVerifiedEmpty(reason) {
      _bootRecoveryNeeded = false;
      _snapshot = null;
      return clearUnverifiedState(reason || 'storage_verified_empty');
    }

    // 미래 PC→폰 확장 슬롯(SyncIngressPort) 예약
    function registerSyncIngressPort(port) {
      if (port !== null && (typeof port !== 'object' || typeof port.receive !== 'function')) {
        throw new Error('Invalid SyncIngressPort: receive() method required');
      }
      _syncIngressPort = port;
      return Boolean(_syncIngressPort);
    }

    return {
      init,
      dispatch,
      dispatchAux,
      flushPending,
      readRootForDisplay,
      reloadFromStorage,
      applyExternalRoot,
      getSnapshot() { return _snapshot; },
      getPendingCount() { return _pendingOps.length; },
      getPendingOpsMeta() { return _pendingOps.map(e => ({ opSeq: e.opSeq, type: e.cmd.type })); },
      isInFlight() { return _inFlight > 0; },
      hasRetryScheduled() { return Boolean(_retryTimer); },
      isBootRecoveryNeeded() { return _bootRecoveryNeeded; },
      isUnverified,
      getVerificationState() { return _verificationState; },
      getUnverifiedReason() { return _unverifiedReason; },
      getUnverifiedMessage() { return _unverifiedMessage; },
      enterUnverifiedState,
      confirmStorageVerifiedEmpty,
      isReadonlySafety() { return Boolean(_readonlySafety || isUnverified()); },
      isPermanentReadonlySafety() { return _readonlySafety; },
      getSafetyWarning() { return isUnverified() ? (_unverifiedMessage || DEFAULT_UNVERIFIED_MSG) : _safetyWarning; },
      enterReadonlySafety,
      subscribe(fn) {
        if (typeof fn === 'function') _listeners.add(fn);
        return () => _listeners.delete(fn);
      },
      registerSyncIngressPort,
      getSyncIngressPort() { return _syncIngressPort; }
    };
  }

  const HBStore = {
    createStore,
    RETRY_DELAYS_MS,
    TIMEOUTS
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = HBStore;
  }
  global.HBStore = HBStore;
})(typeof globalThis !== 'undefined' ? globalThis : window);
