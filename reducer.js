// HB 은행앱 순수 상태 전이 엔진 (BUILD 36 · Phase 1)
// - 7종 Command: PATCH_FIELDS, PATCH_QUOTES, SET_CONFIRM, IMPORT_STOCKS, REPLACE_STATE, RESET_STATE, SYNC_INGRESS
// - 순수 함수: 입력 latestRoot를 절대 변이하지 않으며, DOM/저장소/네트워크 부수효과가 없다.
// - Node.js(단위 시험) 및 브라우저(PWA) 공용 UMD 모듈.
(function (global) {
  'use strict';

  const SCHEMA_VER = 2;
  const COMMAND_TYPES = Object.freeze({
    PATCH_FIELDS: 'PATCH_FIELDS',
    PATCH_QUOTES: 'PATCH_QUOTES',
    SET_CONFIRM: 'SET_CONFIRM',
    IMPORT_STOCKS: 'IMPORT_STOCKS',
    REPLACE_STATE: 'REPLACE_STATE',
    RESET_STATE: 'RESET_STATE',
    SYNC_INGRESS: 'SYNC_INGRESS'
  });

  const QUOTE_ITEM_FIELDS = Object.freeze(['px', 'pxAt', 'chgPct', 'pxUsd', 'fx']);
  const QUOTE_SKD_FIELDS = Object.freeze(['asof', 'dayMove', 'usdKrw']);
  const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

  function clone(v) {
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

  function isValidStableId(id) {
    return typeof id === 'string' && id.trim().length > 0 && id.length <= 64;
  }

  function makeUniqueId(prefix, seen) {
    let n = seen.size + 1;
    let id = prefix + '_' + Date.now().toString(36) + '_' + n + '_' + Math.random().toString(36).slice(2, 6);
    while (seen.has(id)) {
      n++;
      id = prefix + '_' + Date.now().toString(36) + '_' + n + '_' + Math.random().toString(36).slice(2, 6);
    }
    seen.add(id);
    return id;
  }

  function ensureUniqueStockIds(skd) {
    if (!skd || typeof skd !== 'object' || !Array.isArray(skd.accounts)) return;
    const seen = new Set();
    for (const acc of skd.accounts) {
      if (!acc || !Array.isArray(acc.items)) continue;
      for (const it of acc.items) {
        if (!it || typeof it !== 'object') continue;
        if (!isValidStableId(it.id) || seen.has(it.id)) {
          it.id = makeUniqueId('st', seen);
        } else {
          seen.add(it.id);
        }
      }
    }
  }

  function ensureUniqueAccItemIds(accList) {
    if (!Array.isArray(accList)) return;
    const seen = new Set();
    for (const acc of accList) {
      if (!acc || typeof acc !== 'object') continue;
      const list = Array.isArray(acc.it) ? acc.it : (Array.isArray(acc.items) ? acc.items : null);
      if (!list) continue;
      for (const it of list) {
        if (!it || typeof it !== 'object') continue;
        if (!isValidStableId(it.id) || seen.has(it.id)) {
          it.id = makeUniqueId('ai', seen);
        } else {
          seen.add(it.id);
        }
      }
    }
  }

  function findStockItemById(skd, itemId) {
    if (!skd || !Array.isArray(skd.accounts) || !itemId) return null;
    for (let ai = 0; ai < skd.accounts.length; ai++) {
      const acc = skd.accounts[ai];
      const items = acc && Array.isArray(acc.items) ? acc.items : [];
      for (let ii = 0; ii < items.length; ii++) {
        if (items[ii] && items[ii].id === itemId) {
          return { acc, ai, item: items[ii], ii };
        }
      }
    }
    return null;
  }

  function findAccItemById(accList, accIdx, itemId) {
    if (!Array.isArray(accList) || !itemId) return null;
    const getItems = acc => (acc && Array.isArray(acc.it) ? acc.it : (acc && Array.isArray(acc.items) ? acc.items : []));
    if (Number.isInteger(accIdx) && accIdx >= 0 && accIdx < accList.length) {
      const acc = accList[accIdx];
      const items = getItems(acc);
      const idx = items.findIndex(it => it && it.id === itemId);
      if (idx >= 0) return { acc, accIdx, item: items[idx], idx, list: items };
    }
    for (let i = 0; i < accList.length; i++) {
      const acc = accList[i];
      const items = getItems(acc);
      const idx = items.findIndex(it => it && it.id === itemId);
      if (idx >= 0) return { acc, accIdx: i, item: items[idx], idx, list: items };
    }
    return null;
  }

  function syncUsdItemKrwFallback(item, nextFx, prevFx) {
    if (!item || typeof item !== 'object') return;
    const avgUsd = Number(item.avgUsd);
    const fx = Number(nextFx);
    if (!(avgUsd > 0) || !(fx > 1)) return;
    const prevAvg = Number(item.avg);
    const hadValidFx = Number.isFinite(prevFx) && prevFx > 1;
    if (!hadValidFx || !Number.isFinite(prevAvg) || prevAvg <= 0 || prevAvg === Math.round(avgUsd)) {
      const nextAvg = Math.round(avgUsd * fx);
      item.avg = nextAvg;
      item.tp = Math.round(nextAvg * 1.5);
    }
  }

  function createEmptyRoot(defaultStateSnapshot) {
    const baseState = defaultStateSnapshot ? clone(defaultStateSnapshot) : {
      v: 1,
      acc: [],
      skd: { accounts: [] },
      userConfirmedCodes: [],
      importedConfirmedCodes: [],
      pending_unconfirm: [],
      resetEpoch: 0,
      restoreEpoch: 0
    };
    return {
      schemaVer: SCHEMA_VER,
      rev: 0,
      resetEpoch: Number.isInteger(baseState.resetEpoch) ? baseState.resetEpoch : 0,
      restoreEpoch: Number.isInteger(baseState.restoreEpoch) ? baseState.restoreEpoch : 0,
      savedAt: '',
      state: baseState,
      deviceConfirmed: []
    };
  }

  // 허용되지 않는 섹션 통째 덮기 / 행 번호 경로 차단
  function validatePatchChange(ch) {
    if (!ch || typeof ch !== 'object' || typeof ch.path !== 'string' || !ch.path) {
      return { ok: false, reason: 'invalid_change_entry' };
    }
    const p = ch.path;
    if (p === 'acc' || p === 'skd' || p === 'skd.accounts') {
      return { ok: false, reason: 'forbidden_whole_section_patch:' + p };
    }
    if (/^skd\.accounts\.\d+\.items\.\d+/.test(p)) {
      return { ok: false, reason: 'forbidden_row_index_patch:' + p };
    }
    if (/^acc\.\d+(?:\.it)?$/.test(p)) {
      return { ok: false, reason: 'forbidden_whole_account_patch:' + p };
    }
    if (/^acc\.\d+\.(?:items|it)\.\d+/.test(p)) {
      return { ok: false, reason: 'forbidden_acc_row_index_patch:' + p };
    }
    return { ok: true };
  }

  function applySingleFieldChange(state, deviceConfirmed, ch) {
    const p = ch.path;
    const v = ch.value;
    const op = ch.op || '';

    // 1) 계좌 필드 및 계좌 항목 (ID 기반 — acc.it 및 acc.items 모두 지원)
    if (p.startsWith('acc.')) {
      const parts = p.split('.');
      const ai = Number(parts[1]);
      if (!Number.isInteger(ai) || ai < 0 || !Array.isArray(state.acc) || !state.acc[ai]) {
        return { applied: false };
      }
      if (parts.length === 3 && (parts[2] === 'bal' || parts[2] === 'filled' || parts[2] === 'name' || parts[2] === 'bank' || parts[2] === 'note' || parts[2] === 'goal')) {
        state.acc[ai][parts[2]] = clone(v);
        return { applied: true };
      }
      if (parts[2] === 'item' || parts[2] === 'itId') {
        const itemId = ch.itemId || parts[3];
        const fld = ch.field || parts[4];
        const hit = findAccItemById(state.acc, ai, itemId);
        if (!hit) return { applied: false, missingAccItem: true };
        if (op === 'remove_acc_item') {
          hit.list.splice(hit.idx, 1);
          return { applied: true };
        }
        if (fld) {
          if (op === 'delete') delete hit.item[fld];
          else hit.item[fld] = clone(v);
          return { applied: true };
        }
        return { applied: false };
      }
      if ((parts[2] === 'items' || parts[2] === 'it') && op === 'add_acc_item') {
        const key = Array.isArray(state.acc[ai].it) ? 'it' : 'items';
        if (!Array.isArray(state.acc[ai][key])) state.acc[ai][key] = [];
        const itemToAdd = clone(v);
        if (itemToAdd && typeof itemToAdd === 'object') {
          const seen = new Set();
          for (const a of state.acc) {
            const arr = (a && Array.isArray(a.it)) ? a.it : ((a && Array.isArray(a.items)) ? a.items : []);
            for (const it of arr) {
              if (it && it.id) seen.add(it.id);
            }
          }
          if (!isValidStableId(itemToAdd.id) || seen.has(itemToAdd.id)) {
            itemToAdd.id = makeUniqueId('ai', seen);
          }
          state.acc[ai][key].push(itemToAdd);
          return { applied: true };
        }
      }
      return { applied: false };
    }

    // 1-b) 확인/해제 경로 (혼합 PATCH_FIELDS 안전 지원)
    if (p.startsWith('confirmedCodes.')) {
      const c = normCode(p.slice('confirmedCodes.'.length));
      if (!c) return { applied: false };
      const isConfirm = op === 'confirm' || v === true;
      if (ch.itemId) {
        const hit = findStockItemById(state.skd, ch.itemId);
        if (!hit) {
          if (isConfirm) return { applied: false, missingStock: true };
          if (!deviceConfirmed.includes(c)) return { applied: false, missingStock: true };
        }
      }
      if (isConfirm) {
        if (!deviceConfirmed.includes(c)) deviceConfirmed.push(c);
        state.importedConfirmedCodes = normCodeList(state.importedConfirmedCodes).filter(x => x !== c);
      } else {
        const idx = deviceConfirmed.indexOf(c);
        if (idx >= 0) deviceConfirmed.splice(idx, 1);
        state.importedConfirmedCodes = normCodeList(state.importedConfirmedCodes).filter(x => x !== c);
      }
      return { applied: true };
    }

    // 2) 증권 종목 (고유 ID 기반)
    if (p.startsWith('skd.item.')) {
      const rest = p.slice('skd.item.'.length);
      const parts = rest.split('.');
      const itemId = ch.itemId || parts[0];
      if (!itemId || !state.skd || !Array.isArray(state.skd.accounts)) return { applied: false };
      if (op === 'remove_stock_item') {
        const hit = findStockItemById(state.skd, itemId);
        if (!hit) return { applied: false, missingStock: true };
        hit.acc.items.splice(hit.ii, 1);
        return { applied: true };
      }
      if (op === 'move_stock_item') {
        const hit = findStockItemById(state.skd, itemId);
        if (!hit) return { applied: false, missingStock: true };
        const dstAi = Number(v);
        if (!Number.isInteger(dstAi) || dstAi < 0 || !state.skd.accounts[dstAi]) return { applied: false };
        const dstAcc = state.skd.accounts[dstAi];
        if (!Array.isArray(dstAcc.items)) dstAcc.items = [];
        if (hit.acc !== dstAcc) {
          hit.acc.items.splice(hit.ii, 1);
          dstAcc.items.push(hit.item);
        }
        return { applied: true };
      }
      const fld = ch.field || parts[1];
      if (!fld) return { applied: false };
      const hit = findStockItemById(state.skd, itemId);
      if (!hit) return { applied: false, missingStock: true };
      if (fld === 'avgUsd') {
        if (op === 'delete') {
          delete hit.item.avgUsd;
        } else {
          const avgUsdVal = Number(v);
          hit.item.avgUsd = avgUsdVal;
          const latestFx = (Number.isFinite(Number(hit.item.fx)) && Number(hit.item.fx) > 1)
            ? Number(hit.item.fx)
            : ((state.skd && Number.isFinite(Number(state.skd.usdKrw)) && Number(state.skd.usdKrw) > 1) ? Number(state.skd.usdKrw) : 1);
          if (Number.isFinite(avgUsdVal) && avgUsdVal >= 0) {
            const nextAvg = Math.round(avgUsdVal * latestFx);
            hit.item.avg = nextAvg;
            hit.item.tp = Math.round(nextAvg * 1.5);
          }
        }
        return { applied: true };
      }
      if (op === 'delete') delete hit.item[fld];
      else hit.item[fld] = clone(v);
      return { applied: true };
    }

    // 3) 증권 추가/목표/버킷
    if (p.startsWith('skd.')) {
      const sub = p.slice('skd.'.length);
      if (!state.skd || typeof state.skd !== 'object') state.skd = { accounts: [] };
      if (sub === 'goal.target') {
        if (!state.skd.goal) state.skd.goal = {};
        state.skd.goal.target = v;
        return { applied: true };
      }
      if (sub === 'buckets.live.have' || sub === 'buckets.live.month' || sub === 'buckets.long.have') {
        if (!state.skd.buckets) state.skd.buckets = { live: { have: null, month: null }, long: { have: null } };
        if (sub === 'buckets.live.have') { state.skd.buckets.live = state.skd.buckets.live || {}; state.skd.buckets.live.have = v; }
        else if (sub === 'buckets.live.month') { state.skd.buckets.live = state.skd.buckets.live || {}; state.skd.buckets.live.month = v; }
        else { state.skd.buckets.long = state.skd.buckets.long || {}; state.skd.buckets.long.have = v; }
        return { applied: true };
      }
      const parts = sub.split('.');
      if (parts[0] === 'accounts' && parts[2] === 'items' && op === 'add_stock_item') {
        const ai = Number(parts[1]);
        if (!Number.isInteger(ai) || ai < 0 || !Array.isArray(state.skd.accounts) || !state.skd.accounts[ai]) {
          return { applied: false };
        }
        const dstAcc = state.skd.accounts[ai];
        if (!Array.isArray(dstAcc.items)) dstAcc.items = [];
        const itemToAdd = clone(v);
        if (itemToAdd && typeof itemToAdd === 'object') {
          const seen = new Set();
          for (const a of state.skd.accounts) {
            for (const it of (a && Array.isArray(a.items) ? a.items : [])) {
              if (it && it.id) seen.add(it.id);
            }
          }
          if (!isValidStableId(itemToAdd.id)) {
            itemToAdd.id = ch.itemId && !seen.has(ch.itemId) ? ch.itemId : makeUniqueId('st', seen);
          }
          if (Number(itemToAdd.avgUsd) > 0) {
            const latestFx = (Number.isFinite(Number(itemToAdd.fx)) && Number(itemToAdd.fx) > 1)
              ? Number(itemToAdd.fx)
              : ((Number.isFinite(Number(state.skd.usdKrw)) && Number(state.skd.usdKrw) > 1) ? Number(state.skd.usdKrw) : 1);
            if (latestFx > 1) {
              const nextAvg = Math.round(Number(itemToAdd.avgUsd) * latestFx);
              itemToAdd.avg = nextAvg;
              itemToAdd.tp = Math.round(nextAvg * 1.5);
              if (!(Number(itemToAdd.fx) > 1)) itemToAdd.fx = latestFx;
            }
          }
          if (!findStockItemById(state.skd, itemToAdd.id)) {
            dstAcc.items.push(itemToAdd);
          }
          return { applied: true };
        }
      }
      return { applied: false };
    }

    // 4) 설정/구독/기타 스칼라
    if (p.startsWith('set.')) {
      const k = p.slice('set.'.length);
      if (!k) return { applied: false };
      state.set = state.set || {};
      state.set[k] = clone(v);
      return { applied: true };
    }
    if (p.startsWith('subMeta.')) {
      const rest = p.slice('subMeta.'.length);
      const dot = rest.lastIndexOf('.');
      if (dot <= 0) return { applied: false };
      const id = rest.slice(0, dot);
      const fld = rest.slice(dot + 1);
      state.subMeta = state.subMeta || {};
      state.subMeta[id] = state.subMeta[id] || {};
      state.subMeta[id][fld] = clone(v);
      return { applied: true };
    }
    if (p === 'subPlan.active_option') {
      if (state.subPlan && typeof state.subPlan === 'object') state.subPlan.active_option = v;
      return { applied: true };
    }
    if (p === 'subPlan') {
      state.subPlan = clone(v);
      return { applied: true };
    }
    if (p.startsWith('todos.')) {
      const k = p.slice('todos.'.length);
      state.todos = state.todos || {};
      state.todos[k] = clone(v);
      return { applied: true };
    }
    if (p.startsWith('skMood.')) {
      const k = p.slice('skMood.'.length);
      state.skMood = state.skMood || {};
      state.skMood[k] = clone(v);
      return { applied: true };
    }
    if (p.startsWith('rules.')) {
      const k = p.slice('rules.'.length);
      state.rules = state.rules || {};
      state.rules[k] = clone(v);
      return { applied: true };
    }
    if (p.startsWith('use.')) {
      const k = p.slice('use.'.length);
      state.use = state.use || {};
      state.use[k] = clone(v);
      return { applied: true };
    }
    if (p === 'cancel' && op === 'add_unique') {
      if (!Array.isArray(state.cancel)) state.cancel = [];
      if (!state.cancel.includes(v)) state.cancel.push(v);
      return { applied: true };
    }
    const directKeys = ['income', 'includeClaude', 'pm', 'streak', 'lastCapture', 'lastBanksalad', 'legacyCodeNoticeShown', 'spend', 'qhist', 'qtx', 'recurTx'];
    if (directKeys.includes(p)) {
      state[p] = (p === 'includeClaude' || p === 'legacyCodeNoticeShown') ? Boolean(v) : clone(v);
      return { applied: true };
    }
    return { applied: false };
  }

  function reduce(latestRoot, cmd, ctx) {
    if (!cmd || typeof cmd !== 'object' || typeof cmd.type !== 'string') {
      return { ok: false, reason: 'invalid_command' };
    }
    const nowIso = (ctx && typeof ctx.nowIso === 'string') ? ctx.nowIso : new Date().toISOString();
    const pendingUnconfirmSet = new Set(normCodeList(ctx && ctx.pendingUnconfirmCodes));
    const baseRoot = (latestRoot && typeof latestRoot === 'object' && latestRoot.state)
      ? clone(latestRoot)
      : createEmptyRoot(ctx && ctx.defaultStateSnapshot);

    const curRev = Number.isInteger(baseRoot.rev) && baseRoot.rev >= 0 ? baseRoot.rev : 0;
    const curResetEpoch = Number.isInteger(baseRoot.resetEpoch) && baseRoot.resetEpoch >= 0 ? baseRoot.resetEpoch : 0;
    const curRestoreEpoch = Number.isInteger(baseRoot.restoreEpoch) && baseRoot.restoreEpoch >= 0 ? baseRoot.restoreEpoch : 0;

    // ── 1. PATCH_FIELDS ──
    if (cmd.type === COMMAND_TYPES.PATCH_FIELDS) {
      if (Number.isInteger(cmd.baseRestoreEpoch) && cmd.baseRestoreEpoch < curRestoreEpoch) {
        return { ok: false, discarded: true, reason: 'stale_restore_epoch' };
      }
      if (!Array.isArray(cmd.changes) || cmd.changes.length === 0) {
        return { ok: false, reason: 'empty_changes' };
      }
      for (const ch of cmd.changes) {
        const v = validatePatchChange(ch);
        if (!v.ok) return { ok: false, reason: v.reason };
      }
      const nextState = clone(baseRoot.state);
      const nextConfirmed = normCodeList(baseRoot.deviceConfirmed);
      let appliedCount = 0;
      let missingStock = false;
      let missingAccItem = false;
      for (const ch of cmd.changes) {
        if (Number.isInteger(ch.baseRestoreEpoch) && ch.baseRestoreEpoch < curRestoreEpoch) {
          continue;
        }
        const r = applySingleFieldChange(nextState, nextConfirmed, ch);
        if (r.applied) appliedCount++;
        if (r.missingStock) missingStock = true;
        if (r.missingAccItem) missingAccItem = true;
      }
      if (appliedCount === 0) {
        return { ok: false, discarded: true, reason: missingStock ? 'missing_stock' : (missingAccItem ? 'missing_acc_item' : 'no_op'), missingStock, missingAccItem };
      }
      nextState.savedAt = nowIso;
      nextState.resetEpoch = curResetEpoch;
      nextState.restoreEpoch = curRestoreEpoch;
      nextState.userConfirmedCodes = nextConfirmed.filter(c => !pendingUnconfirmSet.has(c));
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: curResetEpoch,
          restoreEpoch: curRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: nextState.userConfirmedCodes.slice()
        },
        meta: { missingStock, missingAccItem }
      };
    }

    // ── 2. PATCH_QUOTES (화이트리스트 전용 · 미확인/해제 코드 차단) ──
    if (cmd.type === COMMAND_TYPES.PATCH_QUOTES) {
      if (Number.isInteger(cmd.baseRestoreEpoch) && cmd.baseRestoreEpoch < curRestoreEpoch) {
        return { ok: false, discarded: true, reason: 'stale_restore_epoch' };
      }
      const nextState = clone(baseRoot.state);
      const confirmedSet = new Set(normCodeList(baseRoot.deviceConfirmed).filter(c => !pendingUnconfirmSet.has(c)));
      let touched = 0;

      if (cmd.skdFields && typeof cmd.skdFields === 'object') {
        const hasItems = Boolean(nextState.skd && Array.isArray(nextState.skd.accounts) && nextState.skd.accounts.some(a => a && Array.isArray(a.items) && a.items.length > 0));
        if (hasItems) {
          for (const [k, val] of Object.entries(cmd.skdFields)) {
            if (!QUOTE_SKD_FIELDS.includes(k)) continue;
            nextState.skd[k] = val;
            touched++;
            if (k === 'usdKrw' && Number(val) > 1) {
              for (const acc of nextState.skd.accounts) {
                for (const ti of (acc && Array.isArray(acc.items) ? acc.items : [])) {
                  if (!ti || typeof ti !== 'object') continue;
                  const prevFx = Number(ti.fx);
                  if (Number(ti.avgUsd) > 0 && (!(prevFx > 1) || ti.avg === Math.round(Number(ti.avgUsd)))) {
                    if (!(prevFx > 1)) ti.fx = val;
                    syncUsdItemKrwFallback(ti, ti.fx || val, prevFx);
                  }
                }
              }
            }
          }
        }
      }

      const patches = Array.isArray(cmd.itemQuotes) ? cmd.itemQuotes : [];
      if (nextState.skd && Array.isArray(nextState.skd.accounts)) {
        for (const pq of patches) {
          if (!pq || typeof pq !== 'object') continue;
          const code = normCode(pq.code);
          if (!code || !confirmedSet.has(code)) continue;
          const fields = pq.fields && typeof pq.fields === 'object' ? pq.fields : {};
          const targets = [];
          if (pq.itemId) {
            const hit = findStockItemById(nextState.skd, pq.itemId);
            if (hit && normCode(hit.item.code) === code) targets.push(hit.item);
          } else {
            for (const acc of nextState.skd.accounts) {
              for (const ti of (acc && Array.isArray(acc.items) ? acc.items : [])) {
                if (ti && normCode(ti.code) === code) targets.push(ti);
              }
            }
          }
          for (const ti of targets) {
            for (const [fk, fv] of Object.entries(fields)) {
              if (!QUOTE_ITEM_FIELDS.includes(fk)) continue;
              const prevFx = Number(ti.fx);
              ti[fk] = fv;
              if (fk === 'fx' && Number(fv) > 1) {
                syncUsdItemKrwFallback(ti, fv, prevFx);
              }
              touched++;
            }
          }
        }
      }

      if (touched === 0) {
        return { ok: false, discarded: true, reason: 'no_quote_fields_applied' };
      }
      nextState.savedAt = nowIso;
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: curResetEpoch,
          restoreEpoch: curRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: Array.from(confirmedSet)
        }
      };
    }

    // ── 3. SET_CONFIRM (confirm / unconfirm) ──
    if (cmd.type === COMMAND_TYPES.SET_CONFIRM) {
      const code = normCode(cmd.code);
      if (!code) return { ok: false, reason: 'invalid_stock_code' };
      const isConfirm = cmd.action === 'confirm' || cmd.confirmed === true;
      if (isConfirm && Number.isInteger(cmd.baseRestoreEpoch) && cmd.baseRestoreEpoch < curRestoreEpoch) {
        return { ok: false, discarded: true, reason: 'stale_restore_epoch' };
      }
      const nextState = clone(baseRoot.state);
      let nextConfirmed = normCodeList(baseRoot.deviceConfirmed);
      let nextImported = normCodeList(nextState.importedConfirmedCodes);

      if (cmd.itemId) {
        const hit = findStockItemById(nextState.skd, cmd.itemId);
        if (!hit) {
          if (isConfirm) return { ok: false, discarded: true, reason: 'missing_stock', missingStock: true };
          if (!nextConfirmed.includes(code)) return { ok: false, discarded: true, reason: 'missing_stock', missingStock: true };
        }
      }

      if (isConfirm) {
        if (!nextConfirmed.includes(code)) nextConfirmed.push(code);
        nextImported = nextImported.filter(c => c !== code);
      } else {
        nextConfirmed = nextConfirmed.filter(c => c !== code);
        nextImported = nextImported.filter(c => c !== code);
      }
      // 다른 코드의 해제 대기가 남아 있으면 보존하되, 이번 confirm 대상 코드는 제외
      nextConfirmed = nextConfirmed.filter(c => c === code ? isConfirm : !pendingUnconfirmSet.has(c));

      nextState.userConfirmedCodes = nextConfirmed.slice();
      nextState.importedConfirmedCodes = nextImported.slice();
      nextState.savedAt = nowIso;
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: curResetEpoch,
          restoreEpoch: curRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: nextConfirmed.slice()
        }
      };
    }

    // ── 4. IMPORT_STOCKS (loadStocks 전용: 기존 deviceConfirmed 및 타 섹션 보존) ──
    if (cmd.type === COMMAND_TYPES.IMPORT_STOCKS) {
      if (!cmd.nextSkd || typeof cmd.nextSkd !== 'object') {
        return { ok: false, reason: 'invalid_next_skd' };
      }
      const nextState = clone(baseRoot.state);
      const mergedSkd = (ctx && typeof ctx.mergeSkd === 'function')
        ? clone(ctx.mergeSkd(nextState.skd, cmd.nextSkd))
        : clone(cmd.nextSkd);
      ensureUniqueStockIds(mergedSkd);
      nextState.skd = mergedSkd;
      const nextRestoreEpoch = curRestoreEpoch + 1;
      // B31③ 핵심: 기존 기기 확인 목록 및 acc/subs/subMeta/subPlan 등 타 섹션은 그대로 유지
      const keptConfirmed = normCodeList(baseRoot.deviceConfirmed).filter(c => !pendingUnconfirmSet.has(c));
      nextState.userConfirmedCodes = keptConfirmed.slice();
      nextState.resetEpoch = curResetEpoch;
      nextState.restoreEpoch = nextRestoreEpoch;
      nextState.savedAt = nowIso;
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: curResetEpoch,
          restoreEpoch: nextRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: keptConfirmed.slice()
        }
      };
    }

    // ── 5. REPLACE_STATE (전체 백업 복원 · 백업 확인 코드 자동 승인 금지 · 부분 JSON 확인 보존) ──
    if (cmd.type === COMMAND_TYPES.REPLACE_STATE) {
      let resolvedSnapshot = cmd.snapshot;
      let isFullBackup = true;
      let resultMsg = '';
      if (!resolvedSnapshot && cmd.importPayload && ctx && typeof ctx.buildImportedStateDraft === 'function') {
        try {
          const draft = ctx.buildImportedStateDraft(cmd.importPayload, baseRoot.state);
          resolvedSnapshot = draft && draft.snapshot ? draft.snapshot : null;
          isFullBackup = Boolean(draft && draft.isFullBackup);
          resultMsg = (draft && typeof draft.msg === 'string') ? draft.msg : '';
        } catch (err) {
          return { ok: false, reason: 'import_draft_error', errorMessage: err && err.message ? err.message : '파일 오류' };
        }
      }
      if (!resolvedSnapshot || typeof resolvedSnapshot !== 'object') {
        return { ok: false, reason: 'invalid_snapshot' };
      }
      const nextState = clone(resolvedSnapshot);
      ensureUniqueStockIds(nextState.skd);
      ensureUniqueAccItemIds(nextState.acc);
      const nextRestoreEpoch = curRestoreEpoch + 1;
      // B11① 핵심: 전체 백업 안의 userConfirmedCodes는 자동 승인하지 않고 importedConfirmedCodes로 분리.
      // 부분 JSON(한 달 기준/이번달 계산/증권 점검표/요금제 계획)은 기존 기기 확인 목록을 보존한다.
      const shouldPreserveConfirmed = typeof cmd.preserveDeviceConfirmed === 'boolean'
        ? cmd.preserveDeviceConfirmed
        : !isFullBackup;
      const importedFromBackup = normCodeList([
        ...(Array.isArray(nextState.userConfirmedCodes) ? nextState.userConfirmedCodes : []),
        ...(Array.isArray(nextState.importedConfirmedCodes) ? nextState.importedConfirmedCodes : [])
      ]);
      const preservedDeviceConfirmed = shouldPreserveConfirmed
        ? normCodeList(baseRoot.deviceConfirmed).filter(c => !pendingUnconfirmSet.has(c))
        : [];
      nextState.userConfirmedCodes = preservedDeviceConfirmed.slice();
      nextState.importedConfirmedCodes = shouldPreserveConfirmed
        ? normCodeList(nextState.importedConfirmedCodes).filter(c => !preservedDeviceConfirmed.includes(c))
        : importedFromBackup.filter(c => !preservedDeviceConfirmed.includes(c));
      nextState.pending_unconfirm = shouldPreserveConfirmed ? Array.from(pendingUnconfirmSet) : [];
      nextState.resetEpoch = curResetEpoch;
      nextState.restoreEpoch = nextRestoreEpoch;
      nextState.savedAt = nowIso;
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: curResetEpoch,
          restoreEpoch: nextRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: preservedDeviceConfirmed.slice()
        },
        meta: { isFullBackup, resultMsg }
      };
    }

    // ── 6. RESET_STATE (초기화 · rev/resetEpoch/restoreEpoch 단조 증가) ──
    if (cmd.type === COMMAND_TYPES.RESET_STATE) {
      const nextState = cmd.defaultSnapshot
        ? clone(cmd.defaultSnapshot)
        : (ctx && ctx.defaultStateSnapshot ? clone(ctx.defaultStateSnapshot) : createEmptyRoot().state);
      const nextResetEpoch = curResetEpoch + 1;
      const nextRestoreEpoch = curRestoreEpoch + 1;
      nextState.userConfirmedCodes = [];
      nextState.importedConfirmedCodes = [];
      nextState.pending_unconfirm = [];
      nextState.legacyCodeNoticeShown = false;
      nextState.resetEpoch = nextResetEpoch;
      nextState.restoreEpoch = nextRestoreEpoch;
      nextState.savedAt = nowIso;
      return {
        ok: true,
        nextRoot: {
          schemaVer: SCHEMA_VER,
          rev: curRev + 1,
          resetEpoch: nextResetEpoch,
          restoreEpoch: nextRestoreEpoch,
          savedAt: nowIso,
          state: nextState,
          deviceConfirmed: []
        }
      };
    }

    // ── 7. SYNC_INGRESS (미래 PC→폰 확장 슬롯 예약 · 36판 미활성) ──
    if (cmd.type === COMMAND_TYPES.SYNC_INGRESS) {
      if (!(ctx && ctx.allowSyncIngress)) {
        return { ok: false, reason: 'sync_ingress_not_enabled' };
      }
      if (!cmd.payload || typeof cmd.payload !== 'object') {
        return { ok: false, reason: 'invalid_ingress_payload' };
      }
      let serializedSize = 0;
      try { serializedSize = JSON.stringify(cmd.payload).length; } catch (_) { return { ok: false, reason: 'unserializable_ingress' }; }
      if (serializedSize > MAX_IMPORT_BYTES) {
        return { ok: false, reason: 'ingress_payload_too_large' };
      }
      // 외부 페이로드의 확인 목록은 자동 승인하지 않고 기존 기기 확인 목록만 유지
      return reduce(baseRoot, {
        type: COMMAND_TYPES.REPLACE_STATE,
        snapshot: cmd.payload,
        preserveDeviceConfirmed: true
      }, ctx);
    }

    return { ok: false, reason: 'unknown_command:' + cmd.type };
  }

  const HBReducer = {
    SCHEMA_VER,
    COMMAND_TYPES,
    QUOTE_ITEM_FIELDS,
    QUOTE_SKD_FIELDS,
    createEmptyRoot,
    validatePatchChange,
    ensureUniqueStockIds,
    ensureUniqueAccItemIds,
    findStockItemById,
    findAccItemById,
    reduce
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = HBReducer;
  }
  global.HBReducer = HBReducer;
})(typeof globalThis !== 'undefined' ? globalThis : window);
