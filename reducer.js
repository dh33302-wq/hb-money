// HB뱅크 순수 상태 전이 엔진 (BUILD 36 · Phase 1)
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

  function getHBPlan() {
    if (global.HBPlan && typeof global.HBPlan.applyOp === 'function') return global.HBPlan;
    if (typeof require === 'function') {
      try { return require('./plan.js'); } catch (_) {}
    }
    return null;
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
      budgetPlan: null,
      balManualAt: {},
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

  // 옛 판이 적은 연도 없는 출금 표시(MM/DD)를 저장된 때 기준으로 한 번만 YYYY-MM-DD로 굳힌다.
  // 그대로 두면 다음 해 같은 날에 '이미 나감'으로 잘못 읽힌다.
  function normalizeFixedOut(state, src) {
    if (!state || !Array.isArray(state.acc)) return state;
    const from = src || state, per = from.per || {};
    const isYmd = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const localYmd = t => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const savedMs = typeof from.savedAt === 'string' ? Date.parse(from.savedAt) : NaN;
    // 이미 나간 날은 저장한 날보다 뒤일 수 없다
    const limit = localYmd(Number.isFinite(savedMs) ? savedMs : Date.now());
    const ref = !Number.isFinite(savedMs) && isYmd(per.end) && per.end < limit ? per.end : limit;
    for (const a of state.acc) {
      for (const x of (a && Array.isArray(a.it) ? a.it : [])) {
        const m = x && typeof x.out === 'string' ? /^(\d{1,2})[/-](\d{1,2})$/.exec(x.out.trim()) : null;
        if (!m) continue;
        const md = `${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
        const inPer = isYmd(per.start) && isYmd(per.end)
          ? [per.start, per.end].map(p => `${p.slice(0, 4)}-${md}`).find(d => d >= per.start && d <= per.end && d <= limit) : null;
        const y = Number(ref.slice(0, 4));
        x.out = inPer || (`${y}-${md}` <= ref ? `${y}-${md}` : `${y - 1}-${md}`);
      }
    }
    return state;
  }

  function parseIsoTimeMs(s) {
    if (typeof s !== 'string') return null;
    const t = s.trim();
    if (!t) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
      const ms = Date.parse(t + 'T00:00:00+09:00');
      return Number.isFinite(ms) ? ms : null;
    }
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? ms : null;
  }

  // 허용되지 않는 섹션 통째 덮기 / 행 번호 경로 차단
  function validatePatchChange(ch) {
    if (!ch || typeof ch !== 'object' || typeof ch.path !== 'string' || !ch.path) {
      return { ok: false, reason: 'invalid_change_entry' };
    }
    const p = ch.path;
    if (p === 'acc' || p === 'skd' || p === 'skd.accounts' || p === 'budgetPlan') {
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

  function applySingleFieldChange(state, deviceConfirmed, ch, ctx) {
    const p = ch.path;
    const v = ch.value;
    const op = ch.op || '';

    // 0) 예산 준비(state.budgetPlan) — 항목·일괄·되돌리기 델타 명령만 허용
    if (p.startsWith('budgetPlan.')) {
      const planMod = getHBPlan();
      if (!planMod) return { applied: false, planReason: 'plan_module_unavailable' };
      const res = planMod.applyOp(state.budgetPlan, { op, value: v }, {
        appAccounts: Array.isArray(state.acc) ? state.acc : [],
        nowIso: ctx && typeof ctx.nowIso === 'string' ? ctx.nowIso : ''
      });
      if (!res || !res.ok) return { applied: false, planReason: (res && res.reason) || 'plan_op_failed' };
      state.budgetPlan = res.plan;
      return { applied: true };
    }

    // 1) 계좌 필드 및 계좌 항목 (ID 기반 — acc.it 및 acc.items 모두 지원)
    if (p.startsWith('acc.')) {
      const parts = p.split('.');
      const ai = Number(parts[1]);
      if (!Number.isInteger(ai) || ai < 0 || !Array.isArray(state.acc) || !state.acc[ai]) {
        return { applied: false };
      }
      if (parts.length === 3 && (parts[2] === 'bal' || parts[2] === 'filled' || parts[2] === 'name' || parts[2] === 'bank' || parts[2] === 'note' || parts[2] === 'goal')) {
        state.acc[ai][parts[2]] = clone(v);
        if (parts[2] === 'bal') {
          if (!state.balManualAt || typeof state.balManualAt !== 'object' || Array.isArray(state.balManualAt)) {
            state.balManualAt = {};
          }
          state.balManualAt[String(ai)] = (typeof ch.at === 'string' && ch.at)
            ? ch.at
            : ((ctx && typeof ctx.nowIso === 'string' && ctx.nowIso) ? ctx.nowIso : new Date().toISOString());
        }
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
    // PC 자동 잔액 '맞추기'(대표가 누른 경우만): 값은 잠금 안 최신 state.autoFeed.fills에서 읽는다
    if (p === 'autoFeed.adopt' && op === 'adopt_feed_bal') {
      const af = state.autoFeed;
      if (!af || typeof af !== 'object' || !af.fills || typeof af.fills !== 'object') return { applied: false };
      const targets = v === 'all' ? Object.keys(af.fills).map(Number) : [Number(v)];
      let n = 0;
      af.balMark = (af.balMark && typeof af.balMark === 'object') ? af.balMark : {};
      af.balAt = (af.balAt && typeof af.balAt === 'object') ? af.balAt : {};
      const fillAt = (af.fillAt && typeof af.fillAt === 'object') ? af.fillAt : {};
      for (const ai of targets) {
        const val = af.fills[String(ai)];
        if (!Number.isInteger(ai) || ai < 0 || !Array.isArray(state.acc) || !state.acc[ai] || typeof val !== 'number' || !Number.isFinite(val)) continue;
        state.acc[ai].bal = val;
        af.balMark[String(ai)] = val;
        if (typeof fillAt[String(ai)] === 'string' && fillAt[String(ai)]) {
          af.balAt[String(ai)] = fillAt[String(ai)];
        }
        n++;
      }
      if (Array.isArray(af.diffs)) af.diffs = af.diffs.filter(d => !(d && targets.includes(d.accIdx)));
      return { applied: n > 0 };
    }
    if (p === 'cancel' && op === 'add_unique') {
      if (!Array.isArray(state.cancel)) state.cancel = [];
      if (!state.cancel.includes(v)) state.cancel.push(v);
      return { applied: true };
    }
    const directKeys = ['income', 'includeClaude', 'pm', 'streak', 'lastCapture', 'lastBanksalad', 'legacyCodeNoticeShown', 'spend', 'qhist', 'qtx', 'recurTx', 'balManualAt'];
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
    normalizeFixedOut(baseRoot.state);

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
      let lastPlanReason = '';
      for (const ch of cmd.changes) {
        if (Number.isInteger(ch.baseRestoreEpoch) && ch.baseRestoreEpoch < curRestoreEpoch) {
          continue;
        }
        const r = applySingleFieldChange(nextState, nextConfirmed, ch, { nowIso });
        if (r.applied) appliedCount++;
        if (r.missingStock) missingStock = true;
        if (r.missingAccItem) missingAccItem = true;
        if (r.planReason) lastPlanReason = r.planReason;
      }
      if (appliedCount === 0) {
        return { ok: false, discarded: true, reason: missingStock ? 'missing_stock' : (missingAccItem ? 'missing_acc_item' : (lastPlanReason || 'no_op')), missingStock, missingAccItem };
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
      if (nextState.budgetPlan && typeof nextState.budgetPlan === 'object' && !Array.isArray(nextState.budgetPlan)) {
        const planMod = getHBPlan();
        nextState.budgetPlan = planMod ? planMod.normalizePlan(nextState.budgetPlan, nextState.acc) : nextState.budgetPlan;
      } else {
        nextState.budgetPlan = null;
      }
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
      if (nextState.budgetPlan === undefined) nextState.budgetPlan = null;
      if (nextState.balManualAt === undefined) nextState.balManualAt = {};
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

    // ── 7. SYNC_INGRESS (37판: PC 자동 자료 반영 · 대표 결정 S7-7 '나') ──
    // 원칙: 잠금 안 최신본(baseRoot) 위에서만 계산한다. 자기 칸(state.autoFeed)·뱅샐 파일 반영 칸만 바꾸고,
    // 대표가 직접 넣은 잔액은 덮어쓰지 않는다(다름 표시만). 확인 목록·증권 종목·복원 번호는 건드리지 않는다.
    if (cmd.type === COMMAND_TYPES.SYNC_INGRESS) {
      if (!(ctx && ctx.allowSyncIngress)) {
        return { ok: false, reason: 'sync_ingress_not_enabled' };
      }
      return reduceSyncIngress(baseRoot, cmd, ctx, { nowIso, curRev, curResetEpoch, curRestoreEpoch });
    }

    return { ok: false, reason: 'unknown_command:' + cmd.type };
  }

  // ── SYNC_INGRESS 본체 (순수 함수 · 시험 가능)
  const FEED_SCHEMA = 'hb-money-feed/1';
  // 자료를 어느 형식으로 풀어 저장했는지. 새 칸(예산 plan·거래 분류 cls)을 모르는 옛 판이 먼저 받은 자료는 같은 번호라도 한 번 다시 푼다.
  const FEED_APPLY_VER = 2;
  const FIXED_OUT_PATH_RE = /^acc\.\d+\.itId\.[A-Za-z0-9_-]{1,64}\.out$/;
  const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

  function maxTxDate(state) {
    let m = '';
    for (const k of ['qtx', 'qhist']) {
      const arr = Array.isArray(state && state[k]) ? state[k] : [];
      for (const t of arr) {
        const d = t && typeof t.d === 'string' ? t.d.slice(0, 10) : '';
        if (YMD_RE.test(d) && d > m) m = d;
      }
    }
    return m;
  }

  // ── 39판: 알림 수집 칸 정리(정한 칸만, 글 길이·숫자 모양 제한) ──
  const BAL_EST_FIELDS = { name: 's120', amt: 'n', at: 's25', est: 'b', stale: 'b' };
  const HOLD_FIELDS = {
    name: 's120', code: 's20', broker: 's40', qty: 'nn', avg: 'nn', price: 'nn', value: 'nn', at: 's25',
    est: 'b', stale: 'b', check: 'b', src: 's20', delta: 'nn', deltaBuyAvg: 'nn', note: 's120'
  };
  const REVIEW_FIELDS = { at: 's25', inst: 's40', why: 's200' };
  const DEBT_FIELDS = { name: 's120', group: 's40', amt: 'nn' };
  const NOTIFY_NUM_KEYS = ['raw', 'skip', 'dup', 'dupSuspect', 'cancelPaired', 'gap', 'added', 'bsCovered', 'cancelBs', 'bsSuspect',
    'unmapped', 'review', 'holdings', 'tradeApplied', 'tradeDelta', 'tradeUnread', 'holdNoQty', 'cut'];
  function pickVal(v, t) {
    if (t === 'b') return v === true;
    if (t === 'n') return (typeof v === 'number' && Number.isFinite(v)) ? v : 0;
    if (t === 'nn') return (typeof v === 'number' && Number.isFinite(v)) ? v : null;
    const max = Number(t.slice(1));
    return typeof v === 'string' ? v.slice(0, max) : '';
  }
  function pickList(arr, max, fields) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const it of arr.slice(0, max)) {
      if (!it || typeof it !== 'object' || Array.isArray(it)) continue;
      const o = {};
      for (const [k, t] of Object.entries(fields)) {
        if (it[k] === undefined && (t === 'nn' || k === 'note')) continue;  // 없는 칸은 비워 둠(보유 기준 미확인 칸 등)
        o[k] = pickVal(it[k], t);
      }
      out.push(o);
    }
    return out;
  }
  function pickNotify(n) {
    if (!n || typeof n !== 'object' || Array.isArray(n)) return null;
    const o = {};
    for (const k of NOTIFY_NUM_KEYS) o[k] = pickVal(n[k], 'n');
    o.held = n.held === true;
    o.holdStale = n.holdStale === true;
    o.holdBase = pickVal(n.holdBase, 's20');
    o.lastRecvAt = pickVal(n.lastRecvAt, 's25');
    o.cutoff = pickVal(n.cutoff, 's25');
    o.stale = Array.isArray(n.stale) ? n.stale.slice(0, 50).map(s => pickVal(s, 's40')) : [];
    return o;
  }

  function reduceSyncIngress(baseRoot, cmd, ctx, cur) {
    const p = cmd.payload;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, reason: 'invalid_ingress_payload' };
    let serializedSize = 0;
    try { serializedSize = JSON.stringify(p).length; } catch (_) { return { ok: false, reason: 'unserializable_ingress' }; }
    if (serializedSize > MAX_IMPORT_BYTES) return { ok: false, reason: 'ingress_payload_too_large' };
    if (p.schema !== FEED_SCHEMA || !/^[0-9a-f]{64}$/.test(String(p.feedId || '')) || !/^\d{4}-\d{2}-\d{2}T/.test(String(p.asOf || ''))) {
      return { ok: false, reason: 'invalid_ingress_payload' };
    }
    const state = clone(baseRoot.state);
    const prev = (state.autoFeed && typeof state.autoFeed === 'object' && !Array.isArray(state.autoFeed)) ? state.autoFeed : {};
    const sameApplyVer = prev.v === FEED_APPLY_VER;
    // 옛 판이 이미 받은 같은 자료를 다시 풀 때는 빠진 예산·거래 분류만 채운다. 잔액·출금 표시는 그 뒤 직접 고쳤을 수 있어 건드리지 않는다.
    const refill = !sameApplyVer && prev.feedId === p.feedId;
    if (sameApplyVer && prev.feedId === p.feedId) return { ok: false, discarded: true, reason: 'feed_already_applied' };
    if (typeof prev.asOf === 'string' && prev.asOf && String(p.asOf) < prev.asOf) {
      return { ok: false, discarded: true, reason: 'feed_older_than_applied' };
    }

    // 화면 쪽 초안(잠금 안에서 최신 상태로 계산): 거래 반영 변경·밥 증가분·통장 짝
    let draft = null;
    if (ctx && typeof ctx.buildIngressDraft === 'function') {
      try {
        draft = ctx.buildIngressDraft(p, clone(state));
      } catch (err) {
        return { ok: false, reason: 'ingress_draft_error', errorMessage: err && err.message ? err.message : '초안 오류' };
      }
    } else if (cmd.draft && typeof cmd.draft === 'object') {
      draft = cmd.draft;
    }
    draft = (draft && typeof draft === 'object') ? draft : {};

    const nextConfirmed = normCodeList(baseRoot.deviceConfirmed);
    const accList = Array.isArray(state.acc) ? state.acc : [];
    const prevMark = (prev.balMark && typeof prev.balMark === 'object') ? prev.balMark : {};
    const prevBalAt = (prev.balAt && typeof prev.balAt === 'object') ? prev.balAt : {};
    const manualAtMap = (state.balManualAt && typeof state.balManualAt === 'object' && !Array.isArray(state.balManualAt)) ? state.balManualAt : {};
    const fallbackManualAt = (typeof state.lastCapture === 'string' && state.lastCapture) ? state.lastCapture : '';
    const defaultFeedBalAt = (typeof p.balancesAt === 'string' && p.balancesAt) ? p.balancesAt : '';
    const keepMap = v => ((v && typeof v === 'object' && !Array.isArray(v)) ? clone(v) : {});
    const balMark = refill ? keepMap(prev.balMark) : {};
    const balAt = Object.assign({}, prevBalAt);
    const fills = refill ? keepMap(prev.fills) : {};
    const fillAt = refill ? keepMap(prev.fillAt) : {};
    const diffs = refill && Array.isArray(prev.diffs) ? clone(prev.diffs) : [];
    const undoBal = {};
    let balApplied = 0;
    const balFills = !refill && Array.isArray(draft.balFills) ? draft.balFills : [];
    for (const f of balFills) {
      const idx = f && Number.isInteger(f.accIdx) ? f.accIdx : -1;
      const val = f && typeof f.value === 'number' && Number.isFinite(f.value) ? Math.round(f.value) : null;
      if (idx < 0 || !accList[idx] || val === null || fills[idx] !== undefined) continue;
      fills[idx] = val;
      const feedAtStr = (f && typeof f.at === 'string' && f.at)
        ? f.at
        : ((f && f.src === 'notify') ? String(p.asOf || '') : defaultFeedBalAt);
      if (feedAtStr) fillAt[idx] = feedAtStr;
      const feedAtMs = parseIsoTimeMs(feedAtStr);
      const curBal = accList[idx].bal;
      const marked = Object.prototype.hasOwnProperty.call(prevMark, String(idx)) ? prevMark[String(idx)] : undefined;
      if (curBal === val) {
        balMark[idx] = val;
        if (feedAtStr) balAt[idx] = feedAtStr;
      } else if (feedAtMs !== null) {
        const mAtStr = (typeof manualAtMap[String(idx)] === 'string' && manualAtMap[String(idx)]) ? manualAtMap[String(idx)] : fallbackManualAt;
        const manualMs = parseIsoTimeMs(mAtStr);
        const curFeedAtMs = (marked !== undefined && curBal === marked) ? parseIsoTimeMs(prevBalAt[String(idx)] || '') : null;
        const newerThanManual = manualMs === null || feedAtMs > manualMs;
        const newerThanPrevAuto = curFeedAtMs === null || feedAtMs >= curFeedAtMs;
        if ((marked !== undefined && curBal === marked && newerThanPrevAuto) || (newerThanManual && newerThanPrevAuto)) {
          undoBal[idx] = curBal;
          accList[idx].bal = val;
          balMark[idx] = val;
          balAt[idx] = feedAtStr;
          balApplied++;
        } else {
          diffs.push({ accIdx: idx, feed: val, cur: (typeof curBal === 'number' && Number.isFinite(curBal)) ? curBal : null });
        }
      } else if (marked !== undefined && curBal === marked) {
        // 시각을 모르면 기존 규칙 유지: 지난번 자동 값 그대로 → 새 자동 값으로 갱신
        undoBal[idx] = curBal;
        accList[idx].bal = val;
        balMark[idx] = val;
        balApplied++;
      } else {
        // 대표가 직접 넣은 값(또는 처음 보는 칸) → 덮어쓰지 않고 다름만 남긴다
        diffs.push({ accIdx: idx, feed: val, cur: (typeof curBal === 'number' && Number.isFinite(curBal)) ? curBal : null });
      }
    }

    // 거래 내역: 폰에 있는 것보다 오래된 파일이면 반영하지 않음, 같은 파일이면 다시 반영하지 않음
    let txApplied = false;
    let txSkip = '';
    const undo = {};
    const tx = draft.tx && typeof draft.tx === 'object' ? draft.tx : null;
    if (tx) {
      const phoneMax = maxTxDate(state);
      const feedMax = YMD_RE.test(String(tx.maxDate || '')) ? tx.maxDate : '';
      const hash = String(tx.hash || '');
      if (!feedMax) txSkip = 'no_dates';
      else if (phoneMax && feedMax < phoneMax) txSkip = 'older_than_phone';
      else if (sameApplyVer && hash && prev.txHash === hash) txSkip = 'same_file';
      else {
        const sameTxFile = Boolean(hash && prev.txHash === hash);
        const ch = (Array.isArray(tx.changes) ? tx.changes : []).filter(c => !(sameTxFile && c && typeof c.path === 'string' && FIXED_OUT_PATH_RE.test(c.path)));
        const okPaths = ch.every(c => c && typeof c.path === 'string' && (['spend', 'qhist', 'qtx', 'recurTx'].includes(c.path) || FIXED_OUT_PATH_RE.test(c.path)));
        if (!okPaths) return { ok: false, reason: 'ingress_forbidden_path' };
        for (const c of ch) {
          if (['spend', 'qhist', 'qtx', 'recurTx'].includes(c.path)) {
            if (!Array.isArray(c.value)) return { ok: false, reason: 'ingress_bad_list' };
            if (c.path === 'spend') undo.spend = clone(Array.isArray(state.spend) ? state.spend : []);
            applySingleFieldChange(state, nextConfirmed, { path: c.path, value: c.value });
          } else {
            const parts = c.path.split('.');
            const hit = findAccItemById(state.acc, Number(parts[1]), parts[3]);
            if (hit && hit.item) {
              undo.out = undo.out || {};
              undo.out[c.path] = hit.item.out === undefined ? null : hit.item.out;
            }
            applySingleFieldChange(state, nextConfirmed, { path: c.path, value: c.value });
          }
        }
        // 밥 증가분은 최신 pm 위에 '변경만' 더한다
        // (옛 판이 이미 더한 같은 파일을 다시 풀 때는 더하지 않는다)
        if (Array.isArray(tx.pmGain) && !sameTxFile) {
          const base = Array.isArray(state.pm) ? state.pm.slice() : [0, 0, 0, 0, 0, 0, 0];
          undo.pm = base.slice();
          state.pm = base.map((m, i) => {
            const g = Number(tx.pmGain[i]);
            return (Number(m) || 0) + (Number.isFinite(g) && g >= 0 && g <= 20 ? g : 0);
          });
        }
        if (YMD_RE.test(String(tx.lastBanksalad || ''))) {
          undo.lastBanksalad = state.lastBanksalad;
          state.lastBanksalad = tx.lastBanksalad;
        }
        txApplied = true;
      }
    }

    // 예산 자료 `plan` 칸: 없으면 그대로 두고, 틀리면 plan 칸만 버리고 나머지 자료는 반영
    let planApplied = false;
    let planDropped = false;
    let planDropReason = '';
    if (p.plan !== undefined) {
      const planMod = getHBPlan();
      if (!planMod) {
        planDropped = true;
        planDropReason = 'plan_module_unavailable';
      } else {
        const pv = planMod.validateFeedPlan(p.plan);
        if (!pv.ok) {
          planDropped = true;
          planDropReason = pv.reason || 'plan_invalid';
        } else {
          const mr = planMod.mergeFeedPlan(state.budgetPlan, p.plan, accList, { nowIso: cur.nowIso });
          if (mr && mr.ok) {
            state.budgetPlan = mr.plan;
            planApplied = true;
          } else {
            planDropped = true;
            planDropReason = (mr && mr.reason) || 'plan_merge_failed';
          }
        }
      }
    }

    const keep = (v, n) => (Array.isArray(v) ? clone(v.slice(0, n)) : []);
    state.autoFeed = {
      v: FEED_APPLY_VER,
      feedId: p.feedId,
      asOf: String(p.asOf),
      appliedAt: cur.nowIso,
      source: (p.source && typeof p.source === 'object') ? clone(p.source) : {},
      balances: keep(p.balances, 300),
      invest: keep(p.invest, 300),
      loans: keep(p.loans, 100),
      debts: pickList(p.debts, 100, DEBT_FIELDS),  // 39판: 보내는 칸은 모두 받는다(계약 문서)
      totals: (p.totals && typeof p.totals === 'object') ? clone(p.totals) : {},
      fills,
      fillAt,
      balMark,
      balAt,
      balancesAt: defaultFeedBalAt,
      diffs,
      ambiguous: keep(draft.ambiguous, 20),
      // 39판: 알림 수집 칸(계약 문서 pc_notify/CONTRACT_PC_PHONE.md) — 이 경로(잠금 안 SYNC_INGRESS)에서만 쓴다
      balEst: pickList(p.balEst, 300, BAL_EST_FIELDS),
      holdings: Array.isArray(p.holdings) ? pickList(p.holdings, 300, HOLD_FIELDS) : null,
      review: pickList(p.review, 200, REVIEW_FIELDS),
      notify: pickNotify(p.notify),
      planAt: planApplied ? String(p.plan.fetchedAt || '') : (prev.planAt || ''),
      planDropReason: planDropped ? planDropReason : '',
      txHash: txApplied ? String(tx.hash || '') : (prev.txHash || ''),
      txMaxDate: txApplied ? String(tx.maxDate || '') : (prev.txMaxDate || ''),
      txAppliedAt: txApplied ? cur.nowIso : (prev.txAppliedAt || ''),
      txSkip,
      undo: (balApplied || txApplied) ? Object.assign({ bal: undoBal }, undo) : (prev.undo || null)
    };
    state.savedAt = cur.nowIso;
    state.resetEpoch = cur.curResetEpoch;
    state.restoreEpoch = cur.curRestoreEpoch;
    return {
      ok: true,
      nextRoot: {
        schemaVer: SCHEMA_VER,
        rev: cur.curRev + 1,
        resetEpoch: cur.curResetEpoch,
        restoreEpoch: cur.curRestoreEpoch,
        savedAt: cur.nowIso,
        state,
        deviceConfirmed: nextConfirmed.slice()
      },
      meta: { balApplied, diffs: diffs.length, txApplied, txSkip, planApplied, planDropped, planDropReason }
    };
  }

  const HBReducer = {
    normalizeFixedOut,
    reduceSyncIngress,
    maxTxDate,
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
