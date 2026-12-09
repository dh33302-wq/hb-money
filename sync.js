// HB 은행앱 창 간 동기화 · 단일 쓰기 창 · 초안 보존 계층 (BUILD 36 · Phase 2)
// - Web Locks API 단일 쓰기 창 (미지원 시 안전하지 않은 LS lease 대신 읽기 전용 안전 모드 격하)
// - BroadcastChannel + 버전 힌트 (유실 전제: 시작 · focus/visibilitychange · 인계 · 조회 전 저장소 재읽기)
// - 구판(schemaVer < 2) 쓰기 인계 요청 거부
// - draftStore: 백그라운드 동기화 시 사용자 편집 초안 보존 및 같은 칸 외부 변경 충돌 안내
(function (global) {
  'use strict';

  const WRITER_LOCK_NAME = 'hb_money_writer';
  const SYNC_CHANNEL_NAME = 'hb_money_sync_v1';
  const SCHEMA_VER = 2;
  const RECLAIM_DELAYS_MS = [80, 220, 500];

  function cloneJson(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_) { return v; }
  }

  function createDraftStore() {
    const _drafts = new Map(); // formKey -> { base: {}, dirty: Set, values: {}, conflicts: {} }

    function ensure(formKey, baseFields) {
      let d = _drafts.get(formKey);
      if (!d) {
        d = {
          base: cloneJson(baseFields || {}),
          dirty: new Set(),
          values: {},
          conflicts: {}
        };
        _drafts.set(formKey, d);
      }
      return d;
    }

    return {
      open(formKey, baseFields) {
        const d = {
          base: cloneJson(baseFields || {}),
          dirty: new Set(),
          values: {},
          conflicts: {}
        };
        _drafts.set(formKey, d);
        return d;
      },
      get(formKey) {
        return _drafts.get(formKey) || null;
      },
      setField(formKey, fieldKey, value, baseFallback) {
        const d = ensure(formKey, {});
        if (!Object.prototype.hasOwnProperty.call(d.base, fieldKey) && baseFallback !== undefined) {
          d.base[fieldKey] = baseFallback;
        }
        d.dirty.add(fieldKey);
        d.values[fieldKey] = value;
        delete d.conflicts[fieldKey];
        return d;
      },
      cleanField(formKey, fieldKey) {
        const d = _drafts.get(formKey);
        if (!d) return false;
        d.dirty.delete(fieldKey);
        delete d.values[fieldKey];
        delete d.conflicts[fieldKey];
        return true;
      },
      getField(formKey, fieldKey, fallback) {
        const d = _drafts.get(formKey);
        if (d && d.dirty.has(fieldKey) && Object.prototype.hasOwnProperty.call(d.values, fieldKey)) {
          return d.values[fieldKey];
        }
        return fallback;
      },
      isDirty(formKey, fieldKey) {
        const d = _drafts.get(formKey);
        if (!d) return false;
        return fieldKey ? d.dirty.has(fieldKey) : d.dirty.size > 0;
      },
      reconcile(formKey, latestFields) {
        const d = _drafts.get(formKey);
        if (!d || !latestFields || typeof latestFields !== 'object') {
          return { updatedCleanFields: [], conflicts: [] };
        }
        const updatedCleanFields = [];
        const newConflicts = [];
        for (const [k, latestVal] of Object.entries(latestFields)) {
          const prevBase = d.base[k];
          if (!d.dirty.has(k)) {
            if (String(prevBase) !== String(latestVal)) {
              d.base[k] = latestVal;
              updatedCleanFields.push({ fieldKey: k, value: latestVal });
            }
          } else {
            const draftVal = d.values[k];
            if (String(prevBase) !== String(latestVal) && String(draftVal) !== String(latestVal)) {
              const conflict = {
                fieldKey: k,
                baseVal: prevBase,
                draftVal,
                latestVal
              };
              d.conflicts[k] = conflict;
              newConflicts.push(conflict);
            }
          }
        }
        return { updatedCleanFields, conflicts: newConflicts };
      },
      getConflicts(formKey) {
        const d = _drafts.get(formKey);
        if (!d) return [];
        return Object.values(d.conflicts);
      },
      resolveConflict(formKey, fieldKey, choice) {
        const d = _drafts.get(formKey);
        if (!d || !d.conflicts[fieldKey]) return false;
        const c = d.conflicts[fieldKey];
        if (choice === 'use_latest') {
          d.base[fieldKey] = c.latestVal;
          d.dirty.delete(fieldKey);
          delete d.values[fieldKey];
        } else {
          // keep_mine: 기준값을 최신값으로 갱신하고 사용자 입력을 유지
          d.base[fieldKey] = c.latestVal;
        }
        delete d.conflicts[fieldKey];
        return true;
      },
      clear(formKey) {
        _drafts.delete(formKey);
      },
      clearAll() {
        _drafts.clear();
      }
    };
  }

  function createSyncController(options) {
    const opts = options || {};
    const storage = opts.storage || global.HBStorage;
    const store = opts.store || null;
    const tabId = opts.tabId || ('tab_' + Math.random().toString(36).slice(2) + '_' + Date.now());
    const onRoleChange = typeof opts.onRoleChange === 'function' ? opts.onRoleChange : () => {};
    const onRootSynced = typeof opts.onRootSynced === 'function' ? opts.onRootSynced : () => {};
    const onCancelQuote = typeof opts.onCancelQuote === 'function' ? opts.onCancelQuote : () => {};
    const onToast = typeof opts.onToast === 'function' ? opts.onToast : () => {};
    const onWriterReclaimed = typeof opts.onWriterReclaimed === 'function' ? opts.onWriterReclaimed : () => {};
    const onRender = typeof opts.onRender === 'function' ? opts.onRender : () => {};
    const getStore = () => (typeof opts.getStore === 'function' ? opts.getStore() : store);

    let _role = 'unknown'; // 'unknown' | 'writer' | 'readonly' | 'handing_off' | 'acquiring'
    let _readonlySafety = false; // 영구 읽기 전용 안전 격하
    let _safetyWarning = '';
    let _unverified = false; // 저장본과 메모리 일치 미확인 상태 (다시 불러오기 성공 시 해제 가능)
    let _unverifiedReason = '';
    let _unverifiedWarning = '';
    let _lastWriterLockErrorCode = '';
    let _writerLockRelease = null;
    let _writerHandoffPromise = null;
    let _handoffAbortController = null;
    let _handoffReqId = '';
    let _handoffInProgress = false;
    let _pendingHandoffReq = null;
    let _reclaimInFlight = false;
    let _reclaimTimers = [];
    let _syncChannel = null;
    let _boundEvents = false;
    let _syncInFlight = null;
    const _listeners = new Set();
    const draftStore = createDraftStore();

    function hasWebLocks() {
      return typeof navigator !== 'undefined' && Boolean(navigator.locks && typeof navigator.locks.request === 'function');
    }

    function emit(ev) {
      for (const fn of Array.from(_listeners)) {
        try { fn(ev); } catch (_) {}
      }
    }

    function setRole(nextRole) {
      if (_role === nextRole) return;
      _role = nextRole;
      try { onRoleChange(_role, { readonlySafety: _readonlySafety, safetyWarning: _safetyWarning }); } catch (_) {}
      emit({ type: 'role_change', role: _role, readonlySafety: _readonlySafety, safetyWarning: _safetyWarning });
    }

    function isUnverified() {
      if (_unverified) return true;
      const st = getStore();
      return Boolean(st && typeof st.isUnverified === 'function' && st.isUnverified());
    }

    function isWriterTab() {
      return _role === 'writer' && !_readonlySafety && !isUnverified();
    }

    function clearReclaimTimers() {
      for (const t of _reclaimTimers) {
        try { clearTimeout(t); } catch (_) {}
      }
      _reclaimTimers = [];
    }

    function postSignal(msg) {
      if (!_syncChannel) return false;
      try {
        _syncChannel.postMessage(Object.assign({
          tabId,
          schemaVer: storage ? storage.SCHEMA_VER : SCHEMA_VER,
          ts: Date.now()
        }, msg));
        return true;
      } catch (err) {
        emit({
          type: 'signal_post_failed',
          msgType: msg && msg.type ? msg.type : '',
          errorMessage: String((err && err.message) || err)
        });
        return false;
      }
    }

    function acquireWriterLockWebLocks(wait, signal) {
      _lastWriterLockErrorCode = '';
      return new Promise(resolve => {
        if (!hasWebLocks()) {
          _lastWriterLockErrorCode = 'LOCK_UNAVAILABLE';
          resolve(false);
          return;
        }
        if (signal && signal.aborted) {
          _lastWriterLockErrorCode = 'LOCK_ABORTED';
          resolve(false);
          return;
        }
        let settled = false;
        const finish = ok => { if (!settled) { settled = true; resolve(ok); } };
        const lockOpts = wait ? (signal ? { signal } : {}) : { ifAvailable: true };
        const classifyLockErr = err => {
          const name = err && typeof err.name === 'string' ? err.name : '';
          if (name === 'SecurityError') return 'LOCK_REJECTED';
          if (name === 'NotSupportedError') return 'LOCK_UNAVAILABLE';
          if (name === 'AbortError') return 'LOCK_ABORTED';
          return 'LOCK_ERROR';
        };
        try {
          navigator.locks.request(WRITER_LOCK_NAME, lockOpts, lock => {
            if (!lock) {
              finish(false);
              return;
            }
            if (storage && typeof storage.setLocalWriterActive === 'function') {
              storage.setLocalWriterActive(true);
            }
            return new Promise(release => {
              _writerLockRelease = () => {
                const fn = release;
                _writerLockRelease = null;
                if (storage && typeof storage.setLocalWriterActive === 'function') {
                  storage.setLocalWriterActive(false);
                }
                fn();
              };
              finish(true);
            });
          }).catch(err => {
            _lastWriterLockErrorCode = classifyLockErr(err);
            finish(false);
          });
        } catch (syncErr) {
          _lastWriterLockErrorCode = classifyLockErr(syncErr);
          finish(false);
        }
      });
    }

    function releaseWriterRole() {
      try { onCancelQuote('writer_handoff'); } catch (_) {}
      if (storage && typeof storage.setLocalWriterActive === 'function') {
        storage.setLocalWriterActive(false);
      }
      if (typeof _writerLockRelease === 'function') {
        const fn = _writerLockRelease;
        _writerLockRelease = null;
        try { fn(); } catch (_) {}
      }
      setRole('readonly');
    }

    function enterUnverified(warning, reason) {
      const nextWarn = (typeof warning === 'string' && warning)
        ? warning
        : (_unverifiedWarning || '저장 상태를 확인하지 못했습니다 · 다시 불러오기');
      const nextReason = (typeof reason === 'string' && reason) ? reason : 'storage_unverified';
      const changed = !_unverified || _unverifiedWarning !== nextWarn || _unverifiedReason !== nextReason;
      _unverified = true;
      _unverifiedReason = nextReason;
      _unverifiedWarning = nextWarn;
      clearReclaimTimers();
      if (_handoffAbortController) {
        try { _handoffAbortController.abort(); } catch (_) {}
      }
      _pendingHandoffReq = null;
      _handoffInProgress = false;
      releaseWriterRole();
      if (changed) {
        emit({ type: 'verification_state_changed', state: 'unverified', unverified: true, reason: _unverifiedReason, warning: _unverifiedWarning });
      }
      try { onRender(); } catch (_) {}
    }

    function clearUnverified(reason) {
      if (!_unverified) return false;
      _unverified = false;
      _unverifiedReason = '';
      _unverifiedWarning = '';
      emit({ type: 'verification_state_changed', state: 'verified', unverified: false, reason: reason || 'storage_verified' });
      try { onRender(); } catch (_) {}
      return true;
    }

    function enterReadonlySafety(warning, reason) {
      const nextWarn = (typeof warning === 'string' && warning)
        ? warning
        : (_safetyWarning || '저장 안전을 위해 읽기 전용 안전 모드로 동작해요.');
      const changed = !_readonlySafety || _safetyWarning !== nextWarn;
      _readonlySafety = true;
      _safetyWarning = nextWarn;
      clearReclaimTimers();
      if (_handoffAbortController) {
        try { _handoffAbortController.abort(); } catch (_) {}
      }
      _pendingHandoffReq = null;
      _handoffInProgress = false;
      releaseWriterRole();
      if (changed) {
        emit({ type: 'safety_degraded', reason: reason || 'readonly_safety', warning: _safetyWarning });
      }
      try { onRender(); } catch (_) {}
    }

    const DEFAULT_UNVERIFIED_WARNING = '저장 상태를 확인하지 못했습니다 · 다시 불러오기';

    function markUnverifiedFromSync(reason, warning, permanent) {
      const nextReason = (typeof reason === 'string' && reason) ? reason : 'sync_read_failed';
      const nextWarn = (typeof warning === 'string' && warning) ? warning : DEFAULT_UNVERIFIED_WARNING;
      const curSt = getStore();
      if (curSt && typeof curSt.enterUnverifiedState === 'function') {
        curSt.enterUnverifiedState(nextReason, nextWarn, permanent ? { permanent: true } : undefined);
      }
      if (!_unverified || _unverifiedReason !== nextReason || _unverifiedWarning !== nextWarn) {
        enterUnverified(nextWarn, nextReason);
      }
      if (permanent && !_readonlySafety) {
        enterReadonlySafety(nextWarn, nextReason);
      }
    }

    // 단독 mock store 단위 시험(store.readRootForDisplay 미제공)용 동일 규칙 폴백
    async function readRootForDisplayFallback(readOpts) {
      const rOpts = readOpts || {};
      const curSt = getStore();
      const reason = rOpts.reason || 'sync_read_failed';
      const hasExplicitDeadline = Number.isFinite(rOpts.deadlineAt) || (Number(rOpts.timeoutMs) > 0);
      const deadlineAt = Number.isFinite(rOpts.deadlineAt)
        ? Number(rOpts.deadlineAt)
        : ((Number(rOpts.timeoutMs) > 0) ? (Date.now() + Number(rOpts.timeoutMs)) : null);
      const ioOpts = deadlineAt !== null ? { deadlineAt } : undefined;
      const failFallback = (code, extra) => {
        const ex = extra || {};
        if (ex.mixedBlocked) return Object.assign({ ok: false, code: 'MIXED_VERSION_BLOCKED', mixedBlocked: true }, ex);
        markUnverifiedFromSync(ex.reason || reason, ex.warning || DEFAULT_UNVERIFIED_WARNING, Boolean(ex.permanent));
        return Object.assign({ ok: false, code: code || 'READ_FAILED', unverified: true, reason: ex.reason || reason }, ex);
      };
      const doRead = async () => {
        if (typeof rOpts.shouldDeferLocked === 'function' && rOpts.shouldDeferLocked()) {
          return { ok: false, deferred: true, code: 'LOCAL_SAVE_PENDING' };
        }
        if (curSt && typeof curSt.isBootRecoveryNeeded === 'function' && curSt.isBootRecoveryNeeded() && typeof storage.migrateLegacyToV2 === 'function') {
          let recMig;
          try {
            recMig = await storage.migrateLegacyToV2({
              skipMixedProbe: false,
              readOnly: _readonlySafety,
              deadlineAt: deadlineAt !== null ? deadlineAt : undefined
            });
          } catch (migErr) {
            return failFallback((migErr && migErr.code) || 'BOOT_RECOVERY_FAILED');
          }
          if (!recMig || typeof recMig !== 'object') return failFallback('BOOT_RECOVERY_FAILED');
          if (recMig.status === 'ambiguous_conflict') {
            return failFallback('ambiguous_conflict', { reason: 'ambiguous_conflict', warning: recMig.warning, permanent: true });
          }
          if (recMig.status === 'mixed_version_blocked') {
            return failFallback('MIXED_VERSION_BLOCKED', { mixedBlocked: true });
          }
          if (recMig.status === 'deferred_read_error' || recMig.status === 'read_failed' || recMig.status === 'migration_write_failed') {
            return failFallback(recMig.errorCode || 'READ_FAILED');
          }
        }
        let readRes;
        let pendingRes;
        try {
          [readRes, pendingRes] = await Promise.all([
            storage.readRoot(ioOpts),
            storage.readPendingUnconfirmStrict(ioOpts)
          ]);
        } catch (readErr) {
          return failFallback((readErr && readErr.code) || 'READ_FAILED', { errorMessage: String((readErr && readErr.message) || readErr) });
        }
        if (!readRes || readRes.ok !== true || typeof readRes.exists !== 'boolean' || (readRes.exists && (!readRes.root || typeof readRes.root !== 'object'))) {
          return failFallback((readRes && readRes.errorCode) || (readRes && readRes.ok === true ? 'INCOMPLETE_ROOT_RESULT' : 'READ_FAILED'));
        }
        if (!pendingRes || pendingRes.readFailed === true || pendingRes.ok === false || !Array.isArray(pendingRes.codes)) {
          return failFallback((pendingRes && pendingRes.timedOut) ? 'PENDING_READ_TIMEOUT' : 'PENDING_READ_FAILED');
        }
        const okRes = {
          ok: true,
          exists: Boolean(readRes.exists && readRes.root),
          root: (readRes.exists && readRes.root) ? readRes.root : null,
          pendingCodes: pendingRes.codes.slice()
        };
        if (typeof rOpts.onReadSuccessLocked === 'function') {
          return { ok: true, result: rOpts.onReadSuccessLocked(okRes), readRes: okRes };
        }
        return okRes;
      };
      if (rOpts.useLock) {
        try {
          if (storage && typeof storage.withStorageLock === 'function') {
            return await storage.withStorageLock(doRead, hasExplicitDeadline ? { deadlineAt } : undefined);
          }
          return await navigator.locks.request(storage.STORAGE_LOCK_NAME || 'hb_money_storage_v1', doRead);
        } catch (lockErr) {
          const code = (lockErr && typeof lockErr.code === 'string' && lockErr.code)
            ? lockErr.code
            : (lockErr && lockErr.name === 'SecurityError' ? 'LOCK_REJECTED' : (lockErr && lockErr.name === 'AbortError' ? 'LOCK_TIMEOUT' : 'LOCK_ERROR'));
          return failFallback(code, { lockFailed: true, timedOut: code === 'LOCK_TIMEOUT', permanent: code === 'LOCK_UNAVAILABLE' });
        }
      }
      try {
        return await doRead();
      } catch (err) {
        return failFallback((err && err.code) || 'READ_FAILED');
      }
    }

    async function syncFromStorage(syncOpts) {
      const sOpts = syncOpts || {};
      const force = Boolean(sOpts.force);
      const st = getStore();
      const wasUnverifiedAtStart = Boolean(isUnverified());
      const effectiveForce = Boolean(force || wasUnverifiedAtStart);
      const syncReason = (typeof sOpts.reason === 'string' && sOpts.reason) ? ('sync_' + sOpts.reason + '_read_failed') : 'sync_read_failed';
      if (!storage || typeof storage.readRoot !== 'function') {
        markUnverifiedFromSync(syncReason, DEFAULT_UNVERIFIED_WARNING, false);
        return { ok: false, code: 'NO_STORAGE', unverified: true };
      }
      if (typeof storage.getMixedVersionState === 'function' && storage.getMixedVersionState().blocked) {
        return { ok: false, code: 'MIXED_VERSION_BLOCKED' };
      }
      if (!effectiveForce && st && (st.isInFlight() || st.getPendingCount() > 0)) {
        return { ok: false, deferred: true, code: 'LOCAL_SAVE_PENDING' };
      }
      if (_syncInFlight) {
        if (!force) {
          return await _syncInFlight;
        }
        const prev = _syncInFlight;
        let prevRes = null;
        try { prevRes = await prev; } catch (_) {}
        if (wasUnverifiedAtStart && prevRes && prevRes.ok && !isUnverified()) {
          return prevRes;
        }
      }

      const run = async () => {
        const deadlineAt = Number.isFinite(sOpts.deadlineAt)
          ? Number(sOpts.deadlineAt)
          : ((Number(sOpts.timeoutMs) > 0) ? (Date.now() + Number(sOpts.timeoutMs)) : undefined);
        const curStAtStart = getStore();
        const readOpts = {
          mode: 'auto_migrate_if_needed',
          includePending: true,
          useLock: hasWebLocks(),
          readOnlyMigration: _readonlySafety,
          deadlineAt,
          timeoutMs: sOpts.timeoutMs,
          reason: syncReason,
          shouldDeferLocked: () => {
            const curSt = getStore();
            const curWasUnv = Boolean(_unverified || (curSt && typeof curSt.isUnverified === 'function' && curSt.isUnverified()));
            const curForce = Boolean(force || curWasUnv);
            return Boolean(!curForce && curSt && (curSt.isInFlight() || curSt.getPendingCount() > 0));
          },
          onReadSuccessLocked: readRes => {
            const curSt = getStore();
            const curWasUnverified = Boolean(_unverified || (curSt && typeof curSt.isUnverified === 'function' && curSt.isUnverified()));
            const curForce = Boolean(force || curWasUnverified);
            const pendingCodes = Array.isArray(readRes.pendingCodes) ? readRes.pendingCodes : [];
            if (!readRes.exists || !readRes.root) {
              if (curWasUnverified) {
                if (curSt && typeof curSt.confirmStorageVerifiedEmpty === 'function') {
                  curSt.confirmStorageVerifiedEmpty(sOpts.reason || 'sync_empty');
                }
                _unverified = false;
                _unverifiedReason = '';
                _unverifiedWarning = '';
                try {
                  onRootSynced(null, {
                    exists: false,
                    pendingCodes,
                    force: curForce,
                    reason: sOpts.reason || 'sync',
                    recoveredFromUnverified: true
                  });
                } catch (_) {}
                emit({ type: 'synced', root: null, exists: false, pendingCodes, reason: sOpts.reason || 'sync', recoveredFromUnverified: true });
                return { ok: true, exists: false, recoveredFromUnverified: true, root: curSt ? curSt.getSnapshot() : null, pendingCodes };
              }
              return { ok: true, exists: false, root: curSt ? curSt.getSnapshot() : null, pendingCodes };
            }
            const latestRoot = readRes.root;
            const localSnap = curSt ? curSt.getSnapshot() : null;
            const localRev = localSnap && Number.isInteger(localSnap.rev) ? localSnap.rev : 0;
            // 계약 5: force 여부와 무관하게 과거 rev(latestRoot.rev < localRev) 역행 적용은 무조건 차단한다.
            if (latestRoot.rev < localRev) {
              return { ok: true, ignoredStale: true, root: localSnap, pendingCodes };
            }
            if (!curForce && latestRoot.rev === localRev && localSnap) {
              return { ok: true, unchanged: true, root: localSnap, pendingCodes };
            }
            const prevConfirmed = (localSnap && Array.isArray(localSnap.deviceConfirmed)) ? localSnap.deviceConfirmed : [];
            const nextConfirmed = Array.isArray(latestRoot.deviceConfirmed) ? latestRoot.deviceConfirmed : [];
            const removedAnyConfirmed = prevConfirmed.some(c => !nextConfirmed.includes(c));
            if (removedAnyConfirmed) {
              try { onCancelQuote('cross_tab_unconfirm'); } catch (_) {}
            }
            if (curSt && typeof curSt.applyExternalRoot === 'function') {
              curSt.applyExternalRoot(latestRoot);
            }
            if (curWasUnverified) {
              _unverified = false;
              _unverifiedReason = '';
              _unverifiedWarning = '';
            }
            try {
              onRootSynced(latestRoot, {
                pendingCodes,
                force: curForce,
                reason: sOpts.reason || 'sync',
                removedAnyConfirmed,
                recoveredFromUnverified: curWasUnverified
              });
            } catch (_) {}
            emit({ type: 'synced', root: latestRoot, pendingCodes, reason: sOpts.reason || 'sync', recoveredFromUnverified: curWasUnverified });
            return { ok: true, exists: true, updated: true, recoveredFromUnverified: curWasUnverified, root: latestRoot, pendingCodes };
          }
        };

        const wrappedRes = (curStAtStart && typeof curStAtStart.readRootForDisplay === 'function')
          ? await curStAtStart.readRootForDisplay(readOpts)
          : await readRootForDisplayFallback(readOpts);

        if (!wrappedRes || !wrappedRes.ok) {
          if (wrappedRes && (wrappedRes.deferred || wrappedRes.mixedBlocked)) {
            return wrappedRes;
          }
          // store.readRootForDisplay가 이미 enterUnverifiedState를 호출했지만,
          // 앱 구독자 없는 단독 단위 시험에서도 sync의 _unverified·writer 반납 상태를 동기화한다.
          if (!_unverified) {
            enterUnverified(DEFAULT_UNVERIFIED_WARNING, (wrappedRes && wrappedRes.reason) || syncReason);
          }
          return wrappedRes || { ok: false, code: 'READ_FAILED', unverified: true };
        }
        return wrappedRes.result || wrappedRes;
      };

      const p = run();
      _syncInFlight = p;
      let syncResult;
      try {
        syncResult = await p;
      } finally {
        if (_syncInFlight === p) _syncInFlight = null;
      }
      if (syncResult && syncResult.ok && syncResult.recoveredFromUnverified && !_readonlySafety && !isUnverified()) {
        if (_role === 'readonly') {
          try { await tryReclaimWriterRole(); } catch (_) {}
        } else {
          try { onRender(); } catch (_) {}
        }
      }
      return syncResult;
    }

    async function tryReclaimWriterRole() {
      if (_readonlySafety || isUnverified()) return false;
      if (storage && storage.getMixedVersionState && storage.getMixedVersionState().blocked) return false;
      if (_role !== 'readonly' || _reclaimInFlight || _writerHandoffPromise) return false;
      _reclaimInFlight = true;
      try {
        const got = await acquireWriterLockWebLocks(false);
        if (!got) return false;
        const syncRes = await syncFromStorage({ force: true, reason: 'reclaim' });
        if (!syncRes || !syncRes.ok) {
          releaseWriterRole();
          return false;
        }
        clearReclaimTimers();
        setRole('writer');
        try { onRender(); } catch (_) {}
        try { onWriterReclaimed(syncRes.root); } catch (_) {}
        return true;
      } finally {
        _reclaimInFlight = false;
      }
    }

    async function initWriterRole(initOpts) {
      const env = storage && typeof storage.checkEnvironment === 'function' ? storage.checkEnvironment() : { hasWebLocks: hasWebLocks(), canWriteSafely: hasWebLocks() };
      if (!env.hasWebLocks || !hasWebLocks()) {
        _readonlySafety = true;
        _safetyWarning = env.warning || 'Web Locks API를 지원하지 않아 다중 창 안전 쓰기를 보장할 수 없어 읽기 전용 안전 모드로 동작해요.';
        setRole('readonly');
        emit({ type: 'safety_degraded', reason: 'no_weblocks', warning: _safetyWarning });
        return false;
      }
      if (initOpts && initOpts.mixedBlocked) {
        setRole('readonly');
        return false;
      }
      const got = await acquireWriterLockWebLocks(false);
      if (!got && (_lastWriterLockErrorCode === 'LOCK_REJECTED' || _lastWriterLockErrorCode === 'LOCK_UNAVAILABLE')) {
        enterReadonlySafety('Web Locks 권한이 거부되어 다중 창 안전 쓰기를 보장할 수 없어 읽기 전용 안전 모드로 동작해요.', 'writer_lock_rejected');
        return false;
      }
      setRole(got ? 'writer' : 'readonly');
      if (!got) {
        clearReclaimTimers();
        for (const ms of RECLAIM_DELAYS_MS) {
          const tid = setTimeout(() => {
            _reclaimTimers = _reclaimTimers.filter(x => x !== tid);
            if (_role === 'readonly') tryReclaimWriterRole().catch(() => {});
          }, ms);
          _reclaimTimers.push(tid);
        }
      }
      return got;
    }

    function completePendingHandoff() {
      const req = _pendingHandoffReq;
      if (!req) return false;
      const st = getStore();
      if (st && st.getPendingCount() > 0) return false;
      _pendingHandoffReq = null;
      const snap = st ? st.getSnapshot() : null;
      releaseWriterRole();
      postSignal({
        type: 'writer_handoff_ready',
        toTab: req.fromTab,
        reqId: req.reqId || '',
        rev: snap && Number.isInteger(snap.rev) ? snap.rev : 0,
        seq: snap && Number.isInteger(snap.rev) ? snap.rev : 0
      });
      _handoffInProgress = false;
      try { onRender(); } catch (_) {}
      return true;
    }

    function cancelPendingHandoff(reason) {
      const req = _pendingHandoffReq;
      if (!req && !_handoffInProgress) return false;
      _pendingHandoffReq = null;
      _handoffInProgress = false;
      if (_role === 'handing_off') {
        setRole('writer');
      }
      if (req) {
        postSignal({
          type: 'writer_handoff_cancelled',
          toTab: req.fromTab,
          reqId: req.reqId || '',
          reason: reason || 'save_failed'
        });
      }
      try { onRender(); } catch (_) {}
      return true;
    }

    async function handleIncomingHandoffRequest(msg) {
      if (!msg || msg.fromTab === tabId) return;
      if (storage && typeof storage.isLegacyHandoffRequest === 'function' && storage.isLegacyHandoffRequest(msg)) {
        postSignal({ type: 'schema_upgrade_required', targetSchema: storage.SCHEMA_VER });
        return;
      }
      if (_role !== 'writer' || _handoffInProgress) return;
      _handoffInProgress = true;
      _pendingHandoffReq = msg;
      try { onCancelQuote('writer_handoff'); } catch (_) {}
      setRole('handing_off');
      try { onRender(); } catch (_) {}
      const st = getStore();
      try {
        if (st && st.getPendingCount() > 0) {
          await st.flushPending();
        }
      } catch (_) {}
      if (st && st.getPendingCount() > 0) {
        // 대기 변경이 남아 있고 재시도가 더 이상 예약되어 있지 않으면 교착을 막기 위해 인계를 취소한다.
        if (typeof st.hasRetryScheduled === 'function' && !st.hasRetryScheduled()) {
          cancelPendingHandoff('save_failed_final');
        }
        return;
      }
      completePendingHandoff();
    }

    async function requestWriterHandoff(reqOpts) {
      if (isUnverified()) {
        onToast(_unverifiedWarning || '저장 상태를 확인하지 못했습니다 · 다시 불러오기');
        return false;
      }
      if (_readonlySafety) {
        onToast(_safetyWarning || '읽기 전용 안전 모드에서는 쓰기 권한을 넘겨받을 수 없어요');
        return false;
      }
      if (storage && storage.getMixedVersionState && storage.getMixedVersionState().blocked) {
        onToast('이전 버전 창이 열려 있어 쓰기 권한을 가져올 수 없어요 · 구판 창을 닫아 주세요');
        return false;
      }
      if (_role === 'writer') return true;
      if (_writerHandoffPromise) return await _writerHandoffPromise;
      const timeoutMs = (reqOpts && Number(reqOpts.timeoutMs) > 0) ? Number(reqOpts.timeoutMs) : 12000;
      _writerHandoffPromise = (async () => {
        clearReclaimTimers();
        setRole('acquiring');
        try { onRender(); } catch (_) {}
        const reqId = tabId + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
        _handoffReqId = reqId;
        const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
        _handoffAbortController = ac;
        let cancelReason = '';
        let timeoutId = null;
        if (ac) {
          timeoutId = setTimeout(() => {
            cancelReason = 'timeout';
            try { ac.abort(); } catch (_) {}
          }, timeoutMs);
        }
        postSignal({
          type: 'writer_handoff_request',
          fromTab: tabId,
          reqId,
          schemaVer: storage ? storage.SCHEMA_VER : SCHEMA_VER
        });
        const got = await acquireWriterLockWebLocks(true, ac ? ac.signal : undefined);
        if (timeoutId) clearTimeout(timeoutId);
        if (!got) {
          setRole('readonly');
          try { onRender(); } catch (_) {}
          if (cancelReason === 'timeout' || (ac && ac.signal.aborted)) {
            onToast('다른 창의 저장 대기 때문에 쓰기 권한을 넘겨받지 못했어요 · 잠시 후 다시 눌러 주세요');
          }
          return false;
        }
        const syncRes = await syncFromStorage({ force: true, reason: 'handoff' });
        if (!syncRes || !syncRes.ok) {
          releaseWriterRole();
          try { onRender(); } catch (_) {}
          onToast('최신 기록을 다시 읽지 못해 쓰기 권한을 넘겨받지 못했어요');
          return false;
        }
        setRole('writer');
        try { onRender(); } catch (_) {}
        onToast('이제 이 창에서 저장할 수 있어요 ✅');
        return true;
      })().finally(() => {
        _writerHandoffPromise = null;
        _handoffAbortController = null;
        _handoffReqId = '';
      });
      return await _writerHandoffPromise;
    }

    function notifyStateUpdated(root, meta) {
      if (!root) return;
      postSignal({
        type: 'state_updated',
        rev: root.rev,
        seq: root.rev,
        resetEpoch: root.resetEpoch,
        restoreEpoch: root.restoreEpoch,
        savedAt: root.savedAt || '',
        unconfirmed: Boolean(meta && meta.unconfirmed)
      });
    }

    function notifyCodeUnconfirmed(code, meta) {
      postSignal({
        type: 'code_unconfirm_pending',
        code: code || '',
        opId: meta && meta.opId ? meta.opId : '',
        generation: meta && Number.isInteger(meta.generation) ? meta.generation : 0
      });
    }

    function setupChannelAndLifecycle() {
      if (_boundEvents) return;
      _boundEvents = true;

      const onSignal = msg => {
        if (!msg || msg.tabId === tabId) return;
        if (msg.type === 'code_unconfirm_pending' || msg.type === 'code_unconfirmed') {
          try { onCancelQuote('cross_tab_unconfirm'); } catch (_) {}
          syncFromStorage({ reason: 'signal_unconfirm' }).catch(() => {});
        } else if (msg.type === 'state_updated') {
          const signalRev = Number.isInteger(msg.rev) ? msg.rev : (Number.isInteger(msg.seq) ? msg.seq : null);
          const curSt = getStore();
          const localSnap = curSt ? curSt.getSnapshot() : null;
          const localRev = localSnap && Number.isInteger(localSnap.rev) ? localSnap.rev : 0;
          const epochAdvanced = Boolean(localSnap && (
            (Number.isInteger(msg.resetEpoch) && Number.isInteger(localSnap.resetEpoch) && msg.resetEpoch > localSnap.resetEpoch) ||
            (Number.isInteger(msg.restoreEpoch) && Number.isInteger(localSnap.restoreEpoch) && msg.restoreEpoch > localSnap.restoreEpoch)
          ));
          if (isUnverified()) {
            if (msg.unconfirmed) {
              try { onCancelQuote('cross_tab_unconfirm'); } catch (_) {}
            }
            syncFromStorage({ force: true, reason: 'signal_update_unverified' }).catch(() => {});
            return;
          }
          // 알림 단계 필터: 현재 메모리 rev 이하의 오래된 state_updated 알림은 저장소 재읽기 없이 버린다.
          if (localSnap && signalRev !== null && signalRev <= localRev && !epochAdvanced) {
            emit({ type: 'stale_signal_ignored', signalType: msg.type, signalRev, localRev });
            return;
          }
          if (msg.unconfirmed) {
            try { onCancelQuote('cross_tab_unconfirm'); } catch (_) {}
          }
          // 6차 수정 단일 규칙: 실패·미완료·LOCK_TIMEOUT·예외는 모두 syncFromStorage -> readRootForDisplay가
          // 일괄 enterUnverifiedState로 처리하므로 개별 호출 지점의 별도 처리/제외 코드를 두지 않는다.
          syncFromStorage({ reason: 'signal_update' }).catch(() => {});
        } else if (msg.type === 'writer_handoff_request') {
          handleIncomingHandoffRequest(msg);
        } else if (msg.type === 'writer_handoff_cancelled' || msg.type === 'schema_upgrade_required') {
          if (_handoffAbortController && (!msg.toTab || msg.toTab === tabId) && (!msg.reqId || msg.reqId === _handoffReqId)) {
            try { _handoffAbortController.abort(); } catch (_) {}
          }
        } else if (msg.type === 'writer_closed') {
          if (isUnverified() && !_readonlySafety) {
            syncFromStorage({ force: true, reason: 'writer_closed_unverified' }).catch(() => {});
          } else if (_role === 'readonly' && !_readonlySafety) {
            setTimeout(() => { tryReclaimWriterRole().catch(() => {}); }, 30);
          }
        }
      };

      try {
        if (typeof BroadcastChannel !== 'undefined') {
          _syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
          _syncChannel.onmessage = ev => onSignal(ev && ev.data);
        }
      } catch (_) {}

      // 계약 5: 알림 유실 전제 — focus / visibilitychange(visible) 복귀 시 저장소 재읽기
      try {
        if (typeof global.addEventListener === 'function') {
          global.addEventListener('focus', () => {
            syncFromStorage({ reason: 'focus' }).catch(() => {});
          });
          global.addEventListener('pagehide', () => {
            clearReclaimTimers();
            if (_handoffAbortController) {
              try { _handoffAbortController.abort(); } catch (_) {}
            }
            if (_role === 'writer' || _role === 'handing_off' || typeof _writerLockRelease === 'function') {
              postSignal({ type: 'writer_closed' });
              releaseWriterRole();
            }
          });
          global.addEventListener('beforeunload', ev => {
            const st = getStore();
            if (st && st.getPendingCount() > 0) {
              ev.preventDefault();
              ev.returnValue = '';
              return '';
            }
          });
        }
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
              syncFromStorage({ reason: 'visibilitychange' }).catch(() => {});
            }
          });
        }
      } catch (_) {}
    }

    function destroy() {
      clearReclaimTimers();
      if (_syncChannel) {
        try { _syncChannel.close(); } catch (_) {}
        _syncChannel = null;
      }
    }

    return {
      tabId,
      WRITER_LOCK_NAME,
      SYNC_CHANNEL_NAME,
      SCHEMA_VER,
      hasWebLocks,
      initWriterRole,
      setupChannelAndLifecycle,
      isWriterTab,
      getRole() { return _role; },
      setRole,
      isUnverified,
      enterUnverified,
      clearUnverified,
      isReadonlySafety() { return Boolean(_readonlySafety || isUnverified()); },
      isPermanentReadonlySafety() { return _readonlySafety; },
      getSafetyWarning() { return isUnverified() ? (_unverifiedWarning || '저장 상태를 확인하지 못했습니다 · 다시 불러오기') : _safetyWarning; },
      enterReadonlySafety,
      isHandoffInProgress() { return _handoffInProgress; },
      hasPendingHandoff() { return Boolean(_pendingHandoffReq); },
      getReclaimState() {
        return {
          inFlight: _reclaimInFlight,
          pendingTimers: _reclaimTimers.length
        };
      },
      requestWriterHandoff,
      handleIncomingHandoffRequest,
      completePendingHandoff,
      cancelPendingHandoff,
      releaseWriterRole,
      tryReclaimWriterRole,
      syncFromStorage,
      notifyStateUpdated,
      notifyCodeUnconfirmed,
      postSignal,
      draftStore,
      subscribe(fn) {
        if (typeof fn === 'function') _listeners.add(fn);
        return () => _listeners.delete(fn);
      },
      destroy
    };
  }

  const HBSync = {
    WRITER_LOCK_NAME,
    SYNC_CHANNEL_NAME,
    SCHEMA_VER,
    createDraftStore,
    createSyncController
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = HBSync;
  }
  global.HBSync = HBSync;
})(typeof globalThis !== 'undefined' ? globalThis : window);
