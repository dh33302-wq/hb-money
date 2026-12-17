// HB뱅크 예산 준비 순수 계산·병합 엔진 (DOM·저장소·네트워크 접근 없음)
// - 기간: 매달 20일 ~ 다음 달 19일 (YYYY-MM-DD 문자열·정수 연산 전용, 시간대 오차 0)
// - 항목: spend(쓰는 돈) · fixed(정해진 날 나가는 돈) · extra(그 기간 추가 지출)
// - 수정 범위: 'only'(이번 달만) · 'future'(다음 달부터 계속)
// - 절대 규칙: 이 코드에는 실제·예시 금액 숫자를 넣지 않는다.
(function (global, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  global.HBPlan = api;
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this), function () {
  'use strict';

  const PLAN_VER = 1;
  const ITEM_TYPES = Object.freeze(['spend', 'fixed', 'extra']);
  const ITEM_TYPE_SET = new Set(ITEM_TYPES);
  const PLAN_LIMITS = Object.freeze({
    accounts: 40,
    items: 400,
    income: 60,
    id: 64,
    key: 64,
    name: 120,
    at: 40
  });
  const SCOPES = Object.freeze({
    ONLY: 'only',
    FUTURE: 'future'
  });
  const OPS = Object.freeze({
    EDIT: 'edit_plan_item',
    ADD: 'add_plan_item',
    SET_OFF: 'set_plan_off',
    BATCH_MOVE: 'batch_plan_move',
    BATCH_OFF: 'batch_plan_off',
    UNDO: 'undo_plan',
    UPSERT_ACCOUNT: 'upsert_plan_account',
    UPSERT_INCOME: 'upsert_plan_income'
  });

  // ── 기본 유틸 ──
  function isPlainObject(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  }

  function isNonEmptyStr(v, maxLen) {
    return typeof v === 'string' && v.trim().length > 0 && v.length <= maxLen;
  }

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v)); } catch (_) { return v; }
  }

  function round1(x) {
    return Math.round(x * 10) / 10;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function pad4(n) {
    return String(n).padStart(4, '0');
  }

  // ── 1. 날짜·기간 계산 (YYYY-MM-DD 문자열·정수 전용, Date 시간대 미사용) ──
  function isLeapYear(y) {
    return (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
  }

  function daysInMonth(y, m) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return 0;
    const tbl = [0, 31, isLeapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return tbl[m];
  }

  function parseYMD(s) {
    if (typeof s !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const y = parseInt(m[1], 10);
    const mo = parseInt(m[2], 10);
    const d = parseInt(m[3], 10);
    if (mo < 1 || mo > 12) return null;
    const maxD = daysInMonth(y, mo);
    if (d < 1 || d > maxD) return null;
    return { y, m: mo, d };
  }

  function isValidYMD(s) {
    return parseYMD(s) !== null;
  }

  function formatYMD(y, m, d) {
    return pad4(y) + '-' + pad2(m) + '-' + pad2(d);
  }

  // 순수 그레고리력 일수 변환 (Howard Hinnant civil-from/to-days 정수 공식)
  function daysFromCivil(y, m, d) {
    const yr = m <= 2 ? y - 1 : y;
    const era = Math.floor(yr / 400);
    const yoe = yr - era * 400;
    const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  }

  function diffDays(a, b) {
    const pa = parseYMD(a);
    const pb = parseYMD(b);
    if (!pa || !pb) return null;
    return daysFromCivil(pb.y, pb.m, pb.d) - daysFromCivil(pa.y, pa.m, pa.d);
  }

  function isValidPeriod(p) {
    const parsed = parseYMD(p);
    return Boolean(parsed && parsed.d === 20);
  }

  function shiftMonth(y, m, delta) {
    const total = y * 12 + (m - 1) + delta;
    const ny = Math.floor(total / 12);
    const nm = ((total % 12) + 12) % 12 + 1;
    return { y: ny, m: nm };
  }

  function periodOf(ymd) {
    const p = parseYMD(ymd);
    if (!p) return null;
    if (p.d >= 20) return formatYMD(p.y, p.m, 20);
    const prevM = shiftMonth(p.y, p.m, -1);
    return formatYMD(prevM.y, prevM.m, 20);
  }

  function prevPeriod(period) {
    const start = periodOf(period);
    if (!start) return null;
    const p = parseYMD(start);
    const pm = shiftMonth(p.y, p.m, -1);
    return formatYMD(pm.y, pm.m, 20);
  }

  function nextPeriod(period) {
    const start = periodOf(period);
    if (!start) return null;
    const p = parseYMD(start);
    const nm = shiftMonth(p.y, p.m, 1);
    return formatYMD(nm.y, nm.m, 20);
  }

  function periodRange(period) {
    const start = periodOf(period);
    if (!start) return null;
    const p = parseYMD(start);
    const nm = shiftMonth(p.y, p.m, 1);
    const end = formatYMD(nm.y, nm.m, 19);
    const span = diffDays(start, end);
    return {
      period: start,
      start,
      end,
      days: span + 1
    };
  }

  function dateInPeriod(day, period) {
    if (!Number.isInteger(day) || day < 1 || day > 31) return null;
    const rng = periodRange(period);
    if (!rng) return null;
    const ps = parseYMD(rng.start);
    const pe = parseYMD(rng.end);
    if (day >= 20) {
      const clamped = Math.min(day, daysInMonth(ps.y, ps.m));
      return formatYMD(ps.y, ps.m, clamped);
    }
    return formatYMD(pe.y, pe.m, day);
  }

  // ── 2. 이름 정규화 및 앱 통장 짝짓기 (feed.js normName 방식 일치) ──
  function normName(s) {
    return String(s || '').replace(/[^0-9A-Za-z가-힣]/g, '').toUpperCase();
  }

  const ACCOUNT_HINTS = [/카카오|꿀벌/, /담배|공부/, /방귀|데이트/, /토스/, /국민|KB/, /빠져나갈|월세/, /작업/];

  function manualLink(a) {
    // 옛 폰 통장은 별도 표식 없이 사용자가 직접 연결한 번호를 저장했다.
    return Number.isInteger(a.appAccIdx) && a.appAccIdx >= 0 &&
      (a.manualLink === true || (a.manualLink === undefined && (a.phoneEdited || a.source === 'phone' || !a.source)));
  }

  function mapPlanAccounts(planAccounts, appAccounts) {
    const rows = (Array.isArray(planAccounts) ? planAccounts : []).filter(a => a && typeof a.id === 'string' && a.id);
    const names = (Array.isArray(appAccounts) ? appAccounts : []).map(a =>
      normName(typeof a === 'string' ? a : a && (a.n || a.name)));
    const byId = {}, list = [], ambiguous = [];
    const hintsEnabled = names.length === ACCOUNT_HINTS.length &&
      names.every((n,i) => ACCOUNT_HINTS[i].test(n) || !ACCOUNT_HINTS.some(re => re.test(n)));
    const claims = new Map();
    const choices = rows.map(a => {
      const n = normName(a.name);
      const manual = manualLink(a);
      let rank = manual ? 0 : Infinity;
      let hits = manual ? [a.appAccIdx] : [];
      if (!manual && n) names.forEach((other, i) => {
        if (!other) return;
        const hint = hintsEnabled && ACCOUNT_HINTS[i];
        const r = n === other ? 1 : (n.includes(other) || other.includes(n)) ? 2 :
          hint && hint.test(n) && hint.test(other) ? 3 : Infinity;
        if (!Number.isFinite(r)) return;
        if (r < rank) { hits = []; rank = r; }
        if (r === rank) hits.push(i);
      });
      if (hits.length === 1) {
        const i = hits[0], prev = claims.get(i);
        if (!prev || rank < prev.rank) claims.set(i, { rank, count: 1 });
        else if (rank === prev.rank) prev.count++;
      }
      return { a, rank, hits };
    });
    for (const {a, rank, hits} of choices) {
      const best = claims.get(hits[0]);
      const appAccIdx = hits.length === 1 && best.rank === rank && best.count === 1 ? hits[0] : null;
      const name = String(a.name || '');
      if (hits.length && appAccIdx === null) ambiguous.push({id:a.id, name, candidates:hits});
      byId[a.id] = appAccIdx;
      list.push({id:a.id, name, appAccIdx});
    }
    return { byId, list, ambiguous };
  }

  function linkAccounts(plan, appAccounts) {
    const rows = plan.accountOrder.map(id => plan.accounts[id]).filter(Boolean);
    const mapped = mapPlanAccounts(rows, appAccounts);
    if (Array.isArray(appAccounts) && appAccounts.length) {
      for (const a of rows) a.appAccIdx = mapped.byId[a.id];
    }
    return mapped;
  }

  // ── 3. 빈 계획 생성 · 정규화 · 검증 ──
  function createEmptyPlan() {
    return {
      v: PLAN_VER,
      accounts: {},
      accountOrder: [],
      items: {},
      periods: {},
      lastUndo: null,
      feedFetchedAt: '',
      updatedAt: ''
    };
  }

  function ensurePeriodBucket(plan, period) {
    if (!plan.periods || typeof plan.periods !== 'object') plan.periods = {};
    if (!plan.periods[period] || typeof plan.periods[period] !== 'object') {
      plan.periods[period] = { overrides: {}, oneshots: {}, income: {} };
    }
    const b = plan.periods[period];
    if (!isPlainObject(b.overrides)) b.overrides = {};
    if (!isPlainObject(b.oneshots)) b.oneshots = {};
    if (!isPlainObject(b.income)) b.income = {};
    return b;
  }

  function cycleError(it, inherited) {
    const cycle = it.cycle === undefined ? (inherited?.cycle || 'm') : it.cycle;
    if (!['m','y','w'].includes(cycle)) return 'invalid_cycle';
    if (it.anchorDate != null && !isValidYMD(it.anchorDate)) return 'invalid_anchorDate';
    const anchor = it.anchorDate || it.date || inherited?.anchorDate || inherited?.date;
    if (cycle !== 'm' && (!isValidYMD(anchor) || (it.date != null && !isValidYMD(it.date)))) return 'invalid_anchorDate';
    return null;
  }

  // 자료와 백업 모두 잘못된 간격 하나 때문에 다른 항목까지 버리지 않는다.
  function rejectedCycles(raw) {
    const rejected = [];
    function check(it, key, period, slot, inherited) {
      if (!isPlainObject(it)) return;
      const reason = cycleError(it, inherited);
      if (reason) rejected.push({key, period, slot, reason});
    }
    for (const [key, it] of Object.entries(raw.items || {})) {
      check(it, key, null, 'items');
      for (const [p, patch] of Object.entries(it?.since || {})) check(patch,key,p,'since',it);
    }
    for (const [p,b] of Object.entries(raw.periods || {})) {
      for (const [key,it] of Object.entries(b?.oneshots || {})) check(it,key,p,'oneshots');
      for (const [key,it] of Object.entries(b?.overrides || {})) check(it,key,p,'overrides',raw.items?.[key]);
    }
    return rejected;
  }

  function normalizePlan(raw, appAccounts) {
    if (!isPlainObject(raw)) return createEmptyPlan();
    const out = createEmptyPlan();
    out.v = PLAN_VER;
    out.feedFetchedAt = typeof raw.feedFetchedAt === 'string' ? raw.feedFetchedAt : '';
    out.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
    if (isPlainObject(raw.accounts)) {
      for (const [id, acc] of Object.entries(raw.accounts)) {
        if (!isNonEmptyStr(id, PLAN_LIMITS.id) || !isPlainObject(acc)) continue;
        out.accounts[id] = {
          id,
          name: typeof acc.name === 'string' ? acc.name.slice(0, PLAN_LIMITS.name) : '',
          appAccIdx: (Number.isInteger(acc.appAccIdx) && acc.appAccIdx >= 0) ? acc.appAccIdx : null,
          manualLink: manualLink(acc),
          shared: Boolean(acc.shared),
          source: acc.source === 'phone' ? 'phone' : 'feed',
          phoneEdited: Boolean(acc.phoneEdited),
          phoneEditedShared: Boolean(acc.phoneEditedShared)
        };
      }
    }
    const orderSeen = new Set();
    const rawOrder = Array.isArray(raw.accountOrder) ? raw.accountOrder : [];
    for (const id of rawOrder) {
      if (typeof id === 'string' && out.accounts[id] && !orderSeen.has(id)) {
        orderSeen.add(id);
        out.accountOrder.push(id);
      }
    }
    for (const id of Object.keys(out.accounts)) {
      if (!orderSeen.has(id)) {
        orderSeen.add(id);
        out.accountOrder.push(id);
      }
    }
    if (isPlainObject(raw.items)) {
      for (const [key, it] of Object.entries(raw.items)) {
        if (!isNonEmptyStr(key, PLAN_LIMITS.key) || !isPlainObject(it)) continue;
        out.items[key] = clone(it);
        out.items[key].key = key;
        if (!isPlainObject(out.items[key].since)) out.items[key].since = {};
      }
    }
    if (isPlainObject(raw.periods)) {
      for (const [per, bucket] of Object.entries(raw.periods)) {
        if (!isValidPeriod(per) || !isPlainObject(bucket)) continue;
        out.periods[per] = {
          overrides: isPlainObject(bucket.overrides) ? clone(bucket.overrides) : {},
          oneshots: isPlainObject(bucket.oneshots) ? clone(bucket.oneshots) : {},
          income: isPlainObject(bucket.income) ? clone(bucket.income) : {}
        };
      }
    }
    if (isPlainObject(raw.lastUndo) && Array.isArray(raw.lastUndo.entries)) {
      out.lastUndo = clone(raw.lastUndo);
    }
    for (const {key,period,slot} of rejectedCycles(out)) {
      if (slot === 'items') delete out.items[key];
      else if (slot === 'since') {
        if (out.items[key]) delete out.items[key].since[period];
      } else if (slot === 'overrides') {
        out.periods[period].overrides[key] = {off:true};
      } else delete out.periods[period].oneshots[key];
    }
    if (Array.isArray(appAccounts)) linkAccounts(out, appAccounts);
    return out;
  }

  // 받은 자료의 plan 칸 검증 (_input/PLAN_CONTRACT.md 원본 기준)
  function validateFeedPlan(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: 'plan_not_object' };
    if (raw.v !== PLAN_VER) return { ok: false, reason: 'plan_version' };
    if (typeof raw.fetchedAt !== 'string' || raw.fetchedAt.length > PLAN_LIMITS.at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw.fetchedAt)) {
      return { ok: false, reason: 'plan_fetchedAt' };
    }
    if (!Array.isArray(raw.accounts) || raw.accounts.length > PLAN_LIMITS.accounts) {
      return { ok: false, reason: 'plan_accounts' };
    }
    const accIds = new Set();
    for (const a of raw.accounts) {
      if (!isPlainObject(a)) return { ok: false, reason: 'plan_account_item' };
      if (!isNonEmptyStr(a.id, PLAN_LIMITS.id) || !isNonEmptyStr(a.name, PLAN_LIMITS.name)) {
        return { ok: false, reason: 'plan_account_fields' };
      }
      if (a.shared !== undefined && typeof a.shared !== 'boolean') {
        return { ok: false, reason: 'plan_account_shared' };
      }
      if (accIds.has(a.id)) return { ok: false, reason: 'plan_account_dup_id' };
      accIds.add(a.id);
    }
    if (!Array.isArray(raw.items) || raw.items.length > PLAN_LIMITS.items) {
      return { ok: false, reason: 'plan_items' };
    }
    const seenItems = new Set();
    const rejectedItems = [];
    for (const it of raw.items) {
      if (!isPlainObject(it)) return { ok: false, reason: 'plan_item_shape' };
      if (!isNonEmptyStr(it.key, PLAN_LIMITS.key)) return { ok: false, reason: 'plan_item_key' };
      if (!isNonEmptyStr(it.name, PLAN_LIMITS.name)) return { ok: false, reason: 'plan_item_name' };
      if (it.accId !== null) {
        if (!isNonEmptyStr(it.accId, PLAN_LIMITS.id) || !accIds.has(it.accId)) {
          return { ok: false, reason: 'plan_item_accId' };
        }
      }
      if (!isNonNegInt(it.amount)) return { ok: false, reason: 'plan_item_amount' };
      const reason = cycleError(it);
      if (reason) {
        rejectedItems.push({key:it.key, period:it.period, reason});
        continue;
      }
      if (it.date !== null && it.date !== undefined && !isValidYMD(it.date)) {
        return { ok: false, reason: 'plan_item_date' };
      }
      if (it.nextPay !== null && it.nextPay !== undefined && !isValidYMD(it.nextPay)) {
        return { ok: false, reason: 'plan_item_nextPay' };
      }
      if (!isValidPeriod(it.period)) return { ok: false, reason: 'plan_item_period' };
      if (!ITEM_TYPE_SET.has(it.type)) return { ok: false, reason: 'plan_item_type' };
      if (typeof it.repeat !== 'boolean' || typeof it.off !== 'boolean' || typeof it.paid !== 'boolean') {
        return { ok: false, reason: 'plan_item_flags' };
      }
      const pair = it.key + '\0' + it.period;
      if (seenItems.has(pair)) return { ok: false, reason: 'plan_item_dup_key_period' };
      seenItems.add(pair);
    }
    if (raw.income !== undefined) {
      if (!Array.isArray(raw.income) || raw.income.length > PLAN_LIMITS.income) {
        return { ok: false, reason: 'plan_income' };
      }
      const seenIncome = new Set();
      for (const inc of raw.income) {
        if (!isPlainObject(inc)) return { ok: false, reason: 'plan_income_shape' };
        if (!isNonEmptyStr(inc.key, PLAN_LIMITS.key)) return { ok: false, reason: 'plan_income_key' };
        if (!isNonEmptyStr(inc.name, PLAN_LIMITS.name)) return { ok: false, reason: 'plan_income_name' };
        if (inc.accId !== null) {
          if (!isNonEmptyStr(inc.accId, PLAN_LIMITS.id) || !accIds.has(inc.accId)) {
            return { ok: false, reason: 'plan_income_accId' };
          }
        }
        if (!isNonNegInt(inc.amount)) return { ok: false, reason: 'plan_income_amount' };
        if (inc.date !== null && inc.date !== undefined && !isValidYMD(inc.date)) {
          return { ok: false, reason: 'plan_income_date' };
        }
        if (!isValidPeriod(inc.period)) return { ok: false, reason: 'plan_income_period' };
        if (typeof inc.done !== 'boolean') return { ok: false, reason: 'plan_income_done' };
        const pair = inc.key + '\0' + inc.period;
        if (seenIncome.has(pair)) return { ok: false, reason: 'plan_income_dup_key_period' };
        seenIncome.add(pair);
      }
    }
    return { ok: true, rejectedItems };
  }

  // 저장·백업용 state.budgetPlan 검증
  function validateStoredPlan(raw) {
    if (raw === null || raw === undefined) return { ok: true };
    if (!isPlainObject(raw)) return { ok: false, error: '백업 budgetPlan은 객체여야 해요' };
    if (raw.v !== PLAN_VER) return { ok: false, error: `지원하지 않는 budgetPlan 버전이에요 (v=${raw.v})` };
    if (raw.accounts !== undefined && !isPlainObject(raw.accounts)) {
      return { ok: false, error: '백업 budgetPlan.accounts 형식이 올바르지 않아요' };
    }
    if (raw.accounts && Object.keys(raw.accounts).length > PLAN_LIMITS.accounts * 2) {
      return { ok: false, error: '백업 budgetPlan.accounts 한도를 초과했어요' };
    }
    if (raw.accountOrder !== undefined && (!Array.isArray(raw.accountOrder) || !raw.accountOrder.every(x => typeof x === 'string'))) {
      return { ok: false, error: '백업 budgetPlan.accountOrder 형식이 올바르지 않아요' };
    }
    if (raw.items !== undefined && !isPlainObject(raw.items)) {
      return { ok: false, error: '백업 budgetPlan.items 형식이 올바르지 않아요' };
    }
    if (raw.items) {
      for (const [k, it] of Object.entries(raw.items)) {
        if (!isNonEmptyStr(k, PLAN_LIMITS.key) || !isPlainObject(it)) {
          return { ok: false, error: `백업 budgetPlan.items[${k}] 형식이 올바르지 않아요` };
        }
        if (!isNonNegInt(it.amount) || !ITEM_TYPE_SET.has(it.type) || typeof it.name !== 'string') {
          return { ok: false, error: `백업 budgetPlan.items[${k}] 값이 올바르지 않아요` };
        }
        if (it.nextPay !== undefined && it.nextPay !== null && !isValidYMD(it.nextPay)) {
          return { ok: false, error: `백업 budgetPlan.items[${k}].nextPay 형식이 올바르지 않아요` };
        }
      }
    }
    if (raw.periods !== undefined && !isPlainObject(raw.periods)) {
      return { ok: false, error: '백업 budgetPlan.periods 형식이 올바르지 않아요' };
    }
    if (raw.periods) {
      for (const [per, bucket] of Object.entries(raw.periods)) {
        if (!isValidPeriod(per) || !isPlainObject(bucket)) {
          return { ok: false, error: `백업 budgetPlan.periods[${per}] 형식이 올바르지 않아요` };
        }
      }
    }
    return { ok: true, rejectedItems:rejectedCycles(raw) };
  }

  // ── 4. 항목 해석 및 중복 의심(maybeDup) 판정 ──
  function normalizeScope(scope) {
    if (scope === 'future' || scope === 'always' || scope === 'recurring' || scope === 'next_onward' || scope === 'from_now') {
      return SCOPES.FUTURE;
    }
    return SCOPES.ONLY;
  }

  function sameAccountForDup(plan, accIdA, accIdB) {
    if (accIdA !== null && accIdB !== null && accIdA === accIdB) return true;
    const accs = (plan && isPlainObject(plan.accounts)) ? plan.accounts : {};
    const idxA = (accIdA !== null && accs[accIdA] && Number.isInteger(accs[accIdA].appAccIdx)) ? accs[accIdA].appAccIdx : null;
    const idxB = (accIdB !== null && accs[accIdB] && Number.isInteger(accs[accIdB].appAccIdx)) ? accs[accIdB].appAccIdx : null;
    return idxA !== null && idxB !== null && idxA === idxB;
  }

  function isNameIncluded(nameA, nameB) {
    const a = normName(nameA);
    const b = normName(nameB);
    if (!a || !b) return false;
    return a.includes(b) || b.includes(a);
  }

  function resolveBaseItemForPeriod(base, period) {
    if (!base || typeof base !== 'object') return null;
    const notStarted = Boolean(base.startPeriod && isValidPeriod(base.startPeriod) && period < base.startPeriod);
    const eff = {
      key: base.key,
      cycle: base.cycle || 'm',
      anchorDate: base.anchorDate || base.date || null,
      name: String(base.name || ''),
      accId: base.accId === undefined ? null : base.accId,
      amount: isNonNegInt(base.amount) ? base.amount : 0,
      type: ITEM_TYPE_SET.has(base.type) ? base.type : 'spend',
      day: Number.isInteger(base.day) ? base.day : (base.date && parseYMD(base.date) ? parseYMD(base.date).d : null),
      date: null,
      period,
      repeat: true,
      off: Boolean(base.off),
      baseOff: Boolean(base.off),
      nextPay: (typeof base.nextPay === 'string' && isValidYMD(base.nextPay)) ? base.nextPay : null,
      nextPayDate: null,
      startPeriod: isValidPeriod(base.startPeriod) ? base.startPeriod : null,
      notStarted,
      skipReason: null,
      paid: false,
      source: base.source === 'phone' ? 'phone' : 'feed',
      phoneEdited: Boolean(base.phoneEdited && (!base.phoneEditedFrom || period >= base.phoneEditedFrom)),
      keepSeparate: Boolean(base.keepSeparate),
      maybeDup: false,
      maybeDupWith: []
    };

    let dayExplicitAfterNextPay = false;
    const npPeriodInit = eff.nextPay ? periodOf(eff.nextPay) : null;
    if (isPlainObject(base.since)) {
      const sincePeriods = Object.keys(base.since).filter(p => isValidPeriod(p) && p <= period).sort();
      for (const sp of sincePeriods) {
        const patch = base.since[sp];
        if (!isPlainObject(patch)) continue;
        if (patch.cycle !== undefined) eff.cycle = patch.cycle;
        if (patch.anchorDate !== undefined) eff.anchorDate = patch.anchorDate;
        if (patch.name !== undefined) eff.name = String(patch.name);
        if (patch.accId !== undefined) eff.accId = patch.accId;
        if (patch.amount !== undefined && isNonNegInt(patch.amount)) eff.amount = patch.amount;
        if (patch.type !== undefined && ITEM_TYPE_SET.has(patch.type)) eff.type = patch.type;
        if (patch.nextPay !== undefined) {
          eff.nextPay = (typeof patch.nextPay === 'string' && isValidYMD(patch.nextPay)) ? patch.nextPay : null;
          dayExplicitAfterNextPay = false;
        }
        if (patch.day !== undefined) {
          eff.day = patch.day;
          const curNpP = eff.nextPay ? periodOf(eff.nextPay) : npPeriodInit;
          if (!curNpP || sp > curNpP) dayExplicitAfterNextPay = true;
        }
        if (patch.off !== undefined) {
          eff.baseOff = Boolean(patch.off);
          eff.off = Boolean(patch.off);
        }
        if (patch.keepSeparate !== undefined) eff.keepSeparate = Boolean(patch.keepSeparate);
        if (patch.phoneEdited) eff.phoneEdited = true;
      }
    }

    const npPeriod = eff.nextPay ? periodOf(eff.nextPay) : null;
    if (eff.nextPay && npPeriod) {
      const npParsed = parseYMD(eff.nextPay);
      if (period === npPeriod) {
        eff.day = npParsed.d;
        eff.date = eff.nextPay;
      } else if (period > npPeriod) {
        if (!dayExplicitAfterNextPay) eff.day = npParsed.d;
        eff.date = eff.day ? dateInPeriod(eff.day, period) : null;
      } else {
        eff.day = npParsed.d;
        eff.date = null;
      }
    } else {
      eff.date = eff.day ? dateInPeriod(eff.day, period) : null;
    }

    if (eff.baseOff) {
      eff.off = true;
      eff.skipReason = 'stopped';
      eff.nextPayDate = null;
    } else if (notStarted) {
      eff.off = true;
      eff.skipReason = 'not_started';
      eff.nextPayDate = eff.day ? dateInPeriod(eff.day, base.startPeriod) : base.startPeriod;
    } else if (eff.nextPay && npPeriod && period < npPeriod) {
      eff.off = true;
      eff.skipReason = 'until_date';
      eff.nextPayDate = eff.nextPay;
    } else {
      eff.off = false;
      eff.skipReason = null;
      eff.nextPayDate = eff.date;
    }
    return eff;
  }

  function resolveRecurring(base, p, ov) {
    const eff = resolveBaseItemForPeriod(ov && ov.nextPay !== undefined ? {...base, nextPay:ov.nextPay} : base, p);
    if (!eff) return null;
    if (isPlainObject(ov)) {
      if (ov.cycle !== undefined) eff.cycle = ov.cycle;
      if (ov.anchorDate !== undefined) eff.anchorDate = ov.anchorDate;
      if (ov.name !== undefined) eff.name = String(ov.name);
      if (ov.accId !== undefined) eff.accId = ov.accId;
      if (ov.amount !== undefined && isNonNegInt(ov.amount)) eff.amount = ov.amount;
      if (ov.type !== undefined && ITEM_TYPE_SET.has(ov.type)) eff.type = ov.type;
      if (ov.date !== undefined && (!eff.nextPay || ov.phoneEditedDate)) {
        eff.date = ov.date;
        eff.day = ov.date ? parseYMD(ov.date)?.d : null;
        if (!eff.off) eff.nextPayDate = eff.date;
      }
      if (ov.off !== undefined) {
        if (ov.off === true) {
          eff.off = true;
          if (!eff.skipReason) {
            eff.skipReason = 'only';
            const nxtP = nextPeriod(p);
            eff.nextPayDate = nxtP ? (eff.day ? dateInPeriod(eff.day, nxtP) : nxtP) : null;
          }
        } else if (!eff.off || ov.phoneEditedOff) {
          eff.off = false;
          eff.skipReason = null;
          if (!eff.date && eff.day) eff.date = dateInPeriod(eff.day, p);
          eff.nextPayDate = eff.date;
        }
      }
      if (ov.paid !== undefined) eff.paid = Boolean(ov.paid);
      if (ov.keepSeparate !== undefined) eff.keepSeparate = Boolean(ov.keepSeparate);
      if (ov.phoneEdited) eff.phoneEdited = true;
    }

    return eff;
  }

  // 하나의 key와 한 건당 금액은 유지하고, 기간 합계와 실제 결제일 목록을 함께 돌려준다.
  function applyCycle(it, range) {
    it.unitAmount = it.amount;
    if (it.cycle === 'm') {
      it.dates = it.date ? [it.date] : [];
      return true;
    }
    const anchor = it.nextPay && periodOf(it.nextPay) <= range.period ? it.nextPay : it.anchorDate;
    const ref = parseYMD(anchor);
    if (!ref) return false;
    const dates = [];
    if (it.cycle === 'y') {
      const startYear = parseYMD(range.start).y, endYear = parseYMD(range.end).y;
      for (let y = startYear; y <= endYear; y++) {
        const d = formatYMD(y, ref.m, Math.min(ref.d, daysInMonth(y, ref.m)));
        if (d >= anchor && d >= range.start && d <= range.end) dates.push(d);
      }
    } else if (it.cycle === 'w') {
      const elapsed = diffDays(anchor, range.start);
      const first = elapsed < 0 ? -elapsed : (7 - elapsed % 7) % 7;
      const start = parseYMD(range.start), lastDay = daysInMonth(start.y,start.m);
      for (let offset = first; offset < range.days; offset += 7) {
        const day = start.d + offset;
        dates.push(dateInPeriod(day > lastDay ? day - lastDay : day, range.period));
      }
    }
    if (!dates.length) return false;
    it.dates = dates;
    it.date = dates[0];
    it.day = parseYMD(it.date).d;
    it.amount = dates.length * it.unitAmount;
    if (!it.off) it.nextPayDate = it.date;
    return true;
  }

  function laterPeriods(plan, p) {
    const periods = new Set(Object.keys(plan.periods || {}));
    for (const it of Object.values(plan.items || {})) {
      if (!it) continue;
      if (it.startPeriod) periods.add(it.startPeriod);
      for (const q of Object.keys(it.since || {})) periods.add(q);
    }
    return [...periods].filter(q => isValidPeriod(q) && q > p).sort();
  }

  function hasPeriodRow(plan, key, p) {
    const b = plan.periods?.[p], base = plan.items?.[key];
    return !!(b?.oneshots?.[key] || b?.overrides?.[key] || base?.since?.[p] ||
      base?.startPeriod === p || base?.feedPeriod === p);
  }

  function skipReason(plan, it, later) {
    if (it.skipReason === 'stopped') return 'stopped';
    if (it.notStarted) return 'before';
    if (it.skipReason === 'until_date') return 'until';
    if (it.repeat && it.skipReason === 'only' && plan.periods?.[it.period]?.overrides?.[it.key]?.phoneEditedOff) return 'paused';
    const base = plan.items?.[it.key];
    for (const p of later) {
      const b = plan.periods?.[p], ov = b?.overrides?.[it.key];
      // 뒤에 다른 항목만 있어도 반복 기본값이 자동으로 생긴다. 실제 받은 행과 구분한다.
      if (!hasPeriodRow(plan,it.key,p)) continue;
      if (b?.oneshots?.[it.key] && !b.oneshots[it.key].off) {
        it.nextPayDate = b.oneshots[it.key].date || null;
        return 'paused';
      }
      if (base) {
        const next = resolveRecurring(base,p,ov);
        if (next && !next.off && applyCycle(next,periodRange(p))) {
          it.nextPayDate = next.date || p;
          return 'paused';
        }
      }
    }
    if (later.length) it.nextPayDate = null;
    return later.length ? 'stopped' : 'off';
  }

  function resolveItems(plan, period) {
    const p = periodOf(period);
    if (!p) return { period: null, items: [], activeItems: [], skippedItems: [], income: [] };
    const safePlan = isPlainObject(plan) ? plan : createEmptyPlan();
    const bucket = (safePlan.periods && isPlainObject(safePlan.periods[p])) ? safePlan.periods[p] : null;
    const overrides = (bucket && isPlainObject(bucket.overrides)) ? bucket.overrides : {};
    const oneshots = (bucket && isPlainObject(bucket.oneshots)) ? bucket.oneshots : {};
    const incomeMap = (bucket && isPlainObject(bucket.income)) ? bucket.income : {};

    const candidates = [];
    const seenKeys = new Set();

    // 1) 반복 기본 항목 + 기간별 override
    if (isPlainObject(safePlan.items)) {
      for (const key of Object.keys(safePlan.items)) {
        const eff = resolveRecurring(safePlan.items[key],p,overrides[key]);
        if (!eff) continue;
        seenKeys.add(key);
        candidates.push(eff);
      }
    }

    // 2) 그 기간 전용 항목 (extra 및 repeat:false)
    for (const key of Object.keys(oneshots)) {
      if (seenKeys.has(key)) continue;
      const it = oneshots[key];
      if (!isPlainObject(it)) continue;
      candidates.push({
        key: it.key || key,
        cycle: it.cycle || 'm',
        anchorDate: it.anchorDate || it.date || null,
        name: String(it.name || ''),
        accId: it.accId === undefined ? null : it.accId,
        amount: isNonNegInt(it.amount) ? it.amount : 0,
        type: ITEM_TYPE_SET.has(it.type) ? it.type : 'extra',
        day: it.date && parseYMD(it.date) ? parseYMD(it.date).d : null,
        date: it.date || null,
        period: p,
        repeat: false,
        off: Boolean(it.off),
        skipReason: it.off ? 'only' : null,
        nextPay: null,
        nextPayDate: it.off ? null : (it.date || null),
        paid: Boolean(it.paid),
        source: it.source === 'phone' ? 'phone' : 'feed',
        phoneEdited: Boolean(it.phoneEdited),
        keepSeparate: Boolean(it.keepSeparate),
        maybeDup: false,
        maybeDupWith: []
      });
    }

    const range = periodRange(p);
    const items = candidates.filter(it => applyCycle(it,range));
    const later = items.some(it => it.off) ? laterPeriods(safePlan,p) : [];
    for (const it of items) it.reason = it.off ? skipReason(safePlan,it,later) : null;

    // 3) 중복 의심(maybeDup) 실시간 보강: 폰에서 넣은 추가 지출(extra) vs 받은 항목(feed)
    const phoneExtras = items.filter(it => !it.off && !it.keepSeparate && it.source === 'phone' && it.type === 'extra');
    const feedItems = items.filter(it => !it.off && !it.keepSeparate && it.source === 'feed');
    for (const pe of phoneExtras) {
      for (const fi of feedItems) {
        if (pe.key === fi.key) continue;
        if (!sameAccountForDup(safePlan, pe.accId, fi.accId)) continue;
        if (!isNameIncluded(pe.name, fi.name)) continue;
        pe.maybeDup = true;
        if (!pe.maybeDupWith.includes(fi.key)) pe.maybeDupWith.push(fi.key);
        fi.maybeDup = true;
        if (!fi.maybeDupWith.includes(pe.key)) fi.maybeDupWith.push(pe.key);
      }
    }

    const activeItems = items.filter(it => !it.off);
    const skippedItems = items.filter(it => it.off);
    const income = Object.values(incomeMap)
      .filter(isPlainObject)
      .map(inc => ({
        key: String(inc.key || ''),
        name: String(inc.name || ''),
        accId: inc.accId === undefined ? null : inc.accId,
        amount: isNonNegInt(inc.amount) ? inc.amount : 0,
        date: inc.date || null,
        period: p,
        done: Boolean(inc.done),
        source: inc.source === 'phone' ? 'phone' : 'feed'
      }));

    return { period: p, items, activeItems, skippedItems, income };
  }

  function defaultSpendItems(plan, period) {
    const p = periodOf(period);
    if (!p || !plan) return [];
    const spend = it => it.type === 'spend' && it.amount > 0;
    if (resolveItems(plan,p).activeItems.some(spend)) return [];
    for (const q of laterPeriods(plan,p)) {
      const rows = resolveItems(plan,q).items.filter(it =>
        it.type === 'spend' && !it.notStarted && hasPeriodRow(plan,it.key,q));
      if (rows.length) return rows.filter(it => !it.off && spend(it));
    }
    return [];
  }

  function matchPayment(plan, period, payment) {
    if (!isPlainObject(payment)) return null;
    const name = normName(payment.name);
    const known = i => Number.isInteger(i) && i >= 0;
    let best = null, tied = false;
    const resolved = resolveItems(plan,period);
    const exactKey = payment.key && resolved.items.find(it => it.key === payment.key);
    if (exactKey && exactKey.off) return null;
    for (const it of resolved.activeItems) {
      if (exactKey && it !== exactKey) continue;
      if (it.type !== 'fixed') continue;
      const idx = plan.accounts?.[it.accId]?.appAccIdx;
      const both = known(idx) && known(payment.accIdx);
      if (both && idx !== payment.accIdx) continue;
      if (payment.key && payment.key === it.key) return it;
      const same = name && name === normName(it.name);
      const included = isNameIncluded(name,it.name);
      const gap = isNonNegInt(payment.amount) && it.unitAmount > 0
        ? Math.abs(payment.amount - it.unitAmount) / it.unitAmount : Infinity;
      const days = isValidYMD(payment.date) && it.dates.length
        ? Math.min(...it.dates.map(d => Math.abs(diffDays(d,payment.date)))) : Infinity;
      if (!included && !(both && gap <= 0.15 && days <= 3)) continue;
      // 이름 → 통장 확인 → 허용 오차에 비례한 금액·날짜 거리. 동률은 임의 선택하지 않는다.
      const distance = (Number.isFinite(gap) ? gap / 0.15 : 2) + (Number.isFinite(days) ? days / 3 : 2);
      const rank = (same ? 0 : included ? 2 : 4) + (both ? 0 : 1);
      if (!best || rank < best.rank || (rank === best.rank && distance < best.distance - 1e-9)) {
        best = {it, rank, distance};
        tied = false;
      } else if (rank === best.rank && Math.abs(distance - best.distance) < 1e-9) tied = true;
    }
    return best && !tied ? best.it : null;
  }

  // 저장 상태 안에도 maybeDup 표시를 반영해 두어 UI·검사가 바로 읽을 수 있게 함
  function annotateMaybeDupForPeriod(plan, period) {
    const p = periodOf(period);
    if (!p || !plan.periods || !plan.periods[p]) return;
    const resolved = resolveItems(plan, p);
    const bucket = plan.periods[p];
    for (const it of resolved.items) {
      if (bucket.oneshots[it.key]) {
        bucket.oneshots[it.key].maybeDup = Boolean(it.maybeDup);
        if (it.maybeDup) bucket.oneshots[it.key].maybeDupWith = it.maybeDupWith.slice();
        else delete bucket.oneshots[it.key].maybeDupWith;
      } else if (plan.items[it.key]) {
        if (it.maybeDup) {
          bucket.overrides[it.key] = Object.assign({}, bucket.overrides[it.key] || {}, {
            maybeDup: true,
            maybeDupWith: it.maybeDupWith.slice()
          });
        } else if (bucket.overrides[it.key] && bucket.overrides[it.key].maybeDup) {
          delete bucket.overrides[it.key].maybeDup;
          delete bucket.overrides[it.key].maybeDupWith;
        }
      }
    }
  }

  // ── 5. 순수 수정 동작 (불변 · 항목 단위 1단계 되돌림 기록) ──
  let _keySeq = 0;
  function makeItemKey(plan, period, prefix) {
    const seen = new Set(Object.keys(plan.items || {}));
    if (plan.periods) {
      for (const b of Object.values(plan.periods)) {
        if (b && b.oneshots) for (const k of Object.keys(b.oneshots)) seen.add(k);
      }
    }
    const base = (prefix || 'u') + '_' + (period ? period.replace(/-/g, '') : 'p');
    let id = base + '_' + (++_keySeq).toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    while (seen.has(id)) {
      id = base + '_' + (++_keySeq).toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    }
    return id.slice(0, PLAN_LIMITS.key);
  }

  function captureUndoSlot(entries, seenSlots, plan, target, period, key) {
    const slotKey = target + '\0' + (period || '') + '\0' + key;
    if (seenSlots.has(slotKey)) return;
    seenSlots.add(slotKey);
    let prev = null;
    if (target === 'base') {
      prev = plan.items && plan.items[key] ? clone(plan.items[key]) : null;
    } else if (target === 'override') {
      prev = (plan.periods && plan.periods[period] && plan.periods[period].overrides && plan.periods[period].overrides[key])
        ? clone(plan.periods[period].overrides[key])
        : null;
    } else if (target === 'oneshot') {
      prev = (plan.periods && plan.periods[period] && plan.periods[period].oneshots && plan.periods[period].oneshots[key])
        ? clone(plan.periods[period].oneshots[key])
        : null;
    }
    entries.push({ target, period: period || null, key, prev });
  }

  function validatePatchFields(patch) {
    if (!isPlainObject(patch)) return { ok: false, reason: 'invalid_patch' };
    const clean = {};
    let count = 0;
    if (Object.prototype.hasOwnProperty.call(patch, 'amount')) {
      if (!isNonNegInt(patch.amount)) return { ok: false, reason: 'invalid_amount' };
      clean.amount = patch.amount;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
      if (!isNonEmptyStr(patch.name, PLAN_LIMITS.name)) return { ok: false, reason: 'invalid_name' };
      clean.name = patch.name.trim();
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'date')) {
      if (patch.date !== null && !isValidYMD(patch.date)) return { ok: false, reason: 'invalid_date' };
      clean.date = patch.date;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'day')) {
      if (patch.day !== null && (!Number.isInteger(patch.day) || patch.day < 1 || patch.day > 31)) {
        return { ok: false, reason: 'invalid_day' };
      }
      clean.day = patch.day;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'accId')) {
      if (patch.accId !== null && !isNonEmptyStr(patch.accId, PLAN_LIMITS.id)) {
        return { ok: false, reason: 'invalid_accId' };
      }
      clean.accId = patch.accId;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'type')) {
      if (!ITEM_TYPE_SET.has(patch.type)) return { ok: false, reason: 'invalid_type' };
      clean.type = patch.type;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'off')) {
      if (typeof patch.off !== 'boolean') return { ok: false, reason: 'invalid_off' };
      clean.off = patch.off;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'paid')) {
      if (typeof patch.paid !== 'boolean') return { ok: false, reason: 'invalid_paid' };
      clean.paid = patch.paid;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'nextPay')) {
      if (patch.nextPay !== null && !isValidYMD(patch.nextPay)) return { ok: false, reason: 'invalid_nextPay' };
      clean.nextPay = patch.nextPay;
      count++;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'keepSeparate')) {
      if (typeof patch.keepSeparate !== 'boolean') return { ok: false, reason: 'invalid_keepSeparate' };
      clean.keepSeparate = patch.keepSeparate;
      count++;
    }
    for (const field of ['cycle','anchorDate']) {
      if (Object.prototype.hasOwnProperty.call(patch,field)) {
        clean[field] = patch[field];
        count++;
      }
    }
    if (count === 0) return { ok: false, reason: 'empty_patch' };
    return { ok: true, clean };
  }

  function applyEditToItemMutable(plan, key, p, scope, clean, undoEntries, seenSlots) {
    const bucket = ensurePeriodBucket(plan, p);
    // 1) 그 기간 전용 항목(oneshot / extra)
    if (bucket.oneshots[key]) {
      captureUndoSlot(undoEntries, seenSlots, plan, 'oneshot', p, key);
      const it = bucket.oneshots[key];
      Object.assign(it, clean);
      it.phoneEdited = true;
      if (Object.prototype.hasOwnProperty.call(clean, 'off')) it.phoneEditedOff = true;
      if (Object.prototype.hasOwnProperty.call(clean, 'paid')) it.phoneEditedPaid = true;
      return { ok: true, kind: 'oneshot' };
    }
    // 2) 반복 항목
    const base = plan.items[key];
    if (!base) return { ok: false, reason: 'item_not_found' };

    // 일정 변경은 선택한 기간부터만 적용한다. 과거의 base와 since는 그대로 둔다.
    const restClean = Object.assign({}, clean);
    // 화면은 다른 칸을 저장할 때도 off:false와 nextPay:null을 보낸다.
    // 단독 off:false(이번에도 내기)와 달리 한 달 편집은 앞서 정한 중단·쉬기를 풀지 않는다.
    if (scope === SCOPES.ONLY && clean.nextPay === null && clean.off !== undefined) {
      delete restClean.nextPay;
    }
    if (scope === SCOPES.ONLY && clean.off === false && Object.keys(clean).length > 1) {
      const prior = resolveRecurring(base,p,bucket.overrides[key]);
      if (clean.nextPay || prior.baseOff || prior.skipReason === 'until_date') delete restClean.off;
    }
    const hasNextPay = restClean.nextPay !== undefined;
    const stop = scope === SCOPES.FUTURE && clean.off === true;
    const until = !!clean.nextPay;
    if (hasNextPay || stop) {
      captureUndoSlot(undoEntries, seenSlots, plan, 'base', null, key);
      for (const [q, patch] of Object.entries(base.since)) {
        if (q < p || !isPlainObject(patch)) continue;
        if (stop || until) delete patch.off;
        delete patch.nextPay;
      }
      const patch = base.since[p] = Object.assign({}, base.since[p], {
        nextPay: stop ? null : clean.nextPay, phoneEdited:true
      });
      if (until && !stop) patch.off = false;
      base.phoneEditedNextPay = true;
      base.phoneEdited = true;
      if (!base.phoneEditedFrom || p < base.phoneEditedFrom) base.phoneEditedFrom = p;
      for (const [q, b] of Object.entries(plan.periods)) {
        const ov = b.overrides[key];
        if (q < p || !isPlainObject(ov)) continue;
        captureUndoSlot(undoEntries, seenSlots, plan, 'override', q, key);
        delete ov.nextPay;
        // 이전 '이번에도 내기'까지 취소하되 금액·통장 등 다른 수정은 보존한다.
        if (stop || until) {
          if (ov.off === false || q === p) {
            delete ov.off;
            delete ov.phoneEditedOff;
          }
          if (until && !ov.phoneEditedDate) delete ov.date;
        }
      }
      delete restClean.nextPay;
      if (!Object.keys(restClean).length) return { ok:true, kind:'base_nextPay' };
    }

    if (scope === SCOPES.FUTURE) {
      captureUndoSlot(undoEntries, seenSlots, plan, 'base', null, key);
      if (bucket.overrides[key]) captureUndoSlot(undoEntries, seenSlots, plan, 'override', p, key);
      if (!isPlainObject(base.since)) base.since = {};
      const sincePatch = Object.assign({}, base.since[p] || {});
      for (const [k, v] of Object.entries(restClean)) {
        if (k === 'paid') continue; // paid는 그 기간 상태
        if (k === 'date') {
          sincePatch.day = v ? parseYMD(v).d : null;
        } else {
          sincePatch[k] = v;
        }
      }
      sincePatch.phoneEdited = true;
      base.since[p] = sincePatch;
      base.phoneEdited = true;
      if (!base.phoneEditedFrom || p < base.phoneEditedFrom) base.phoneEditedFrom = p;
      if (Object.prototype.hasOwnProperty.call(restClean, 'off')) {
        base.phoneEditedOff = true;
        if (!base.phoneEditedOffFrom || p < base.phoneEditedOffFrom) base.phoneEditedOffFrom = p;
      }
      // 이번 기간(및 이후 폰 미수정 기간)에 같은 필드의 이전 덮어쓰기가 있다면 정리해 새 값이 즉시 반영되게 함
      const allPeriods = Object.keys(plan.periods || {}).filter(q => isValidPeriod(q) && q >= p).sort();
      for (const q of allPeriods) {
        const bq = plan.periods[q];
        if (!bq || !isPlainObject(bq.overrides) || !isPlainObject(bq.overrides[key])) continue;
        if (q !== p && bq.overrides[key].phoneEdited) continue;
        captureUndoSlot(undoEntries, seenSlots, plan, 'override', q, key);
        for (const k of Object.keys(restClean)) {
          if (k === 'paid') continue;
          delete bq.overrides[key][k];
        }
        if (Object.prototype.hasOwnProperty.call(restClean, 'date')) delete bq.overrides[key].date;
      }
      if (Object.prototype.hasOwnProperty.call(restClean, 'paid')) {
        captureUndoSlot(undoEntries, seenSlots, plan, 'override', p, key);
        bucket.overrides[key] = Object.assign({}, bucket.overrides[key] || {}, {
          paid: restClean.paid,
          phoneEditedPaid: true
        });
      }
      return { ok: true, kind: 'base_future' };
    }

    // scope === 'only' (이번 달만)
    captureUndoSlot(undoEntries, seenSlots, plan, 'override', p, key);
    const effBefore = resolveBaseItemForPeriod(base, p);
    const prevOv = isPlainObject(bucket.overrides[key]) ? bucket.overrides[key] : {};
    const nextOv = Object.assign({}, prevOv);
    // 처음 폰에서 이번 달만 고칠 때, 현재 보던 값도 함께 고정해 이후 자료 수신이 다른 칸을 흔들지 않게 보호
    if (!nextOv.phoneEdited && effBefore) {
      if (nextOv.name === undefined) nextOv.name = effBefore.name;
      if (nextOv.accId === undefined) nextOv.accId = effBefore.accId;
      if (nextOv.amount === undefined) nextOv.amount = effBefore.amount;
      if (nextOv.type === undefined) nextOv.type = effBefore.type;
      if (nextOv.date === undefined) nextOv.date = effBefore.date;
      // 금액 등 다른 칸을 고친 사실은 납부 재개 의사가 아니다.
    }
    Object.assign(nextOv, restClean);
    nextOv.phoneEdited = true;
    if (restClean.date !== undefined) nextOv.phoneEditedDate = true;
    if (Object.prototype.hasOwnProperty.call(restClean, 'off')) nextOv.phoneEditedOff = true;
    if (Object.prototype.hasOwnProperty.call(restClean, 'paid')) nextOv.phoneEditedPaid = true;
    bucket.overrides[key] = nextOv;
    return { ok: true, kind: 'override_only' };
  }

  function editItem(plan, params, opts) {
    if (!isPlainObject(params)) return { ok: false, reason: 'invalid_params' };
    const p = periodOf(params.period);
    if (!p) return { ok: false, reason: 'invalid_period' };
    const key = typeof params.key === 'string' ? params.key.trim() : '';
    if (!key) return { ok: false, reason: 'invalid_key' };
    const vp = validatePatchFields(params.patch);
    if (!vp.ok) return vp;
    if (vp.clean.date && periodOf(vp.clean.date) !== p) return { ok:false, reason:'date_out_of_period' };

    const scope = normalizeScope(params.scope);
    const next = normalizePlan(plan);
    const original = next.periods[p]?.oneshots[key] || next.items[key];
    if (original) {
      const inherited = original.repeat ? resolveBaseItemForPeriod(original,p) : original;
      const current = {...inherited, ...next.periods[p]?.overrides[key]};
      if (vp.clean.date && vp.clean.anchorDate === undefined) vp.clean.anchorDate = vp.clean.date;
      const reason = cycleError(vp.clean, current);
      if (reason) return {ok:false, reason};
    }
    const undoEntries = [];
    const seenSlots = new Set();
    const r = applyEditToItemMutable(next, key, p, scope, vp.clean, undoEntries, seenSlots);
    if (!r.ok) return r;

    const nowIso = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : '';
    next.lastUndo = { id: 'u_' + Date.now().toString(36) + '_' + (++_keySeq), op: OPS.EDIT, at: nowIso, entries: undoEntries };
    next.updatedAt = nowIso;
    annotateMaybeDupForPeriod(next, p);
    return { ok: true, plan: next, key, period: p, scope };
  }

  function addItem(plan, params, opts) {
    if (!isPlainObject(params) || !isPlainObject(params.item)) return { ok: false, reason: 'invalid_params' };
    const p = periodOf(params.period || params.item.period);
    if (!p) return { ok: false, reason: 'invalid_period' };
    const raw = params.item;
    const type = raw.type === undefined ? 'extra' : raw.type;
    if (!ITEM_TYPE_SET.has(type)) return { ok: false, reason: 'invalid_type' };
    if (!isNonEmptyStr(raw.name, PLAN_LIMITS.name)) return { ok: false, reason: 'invalid_name' };
    if (!isNonNegInt(raw.amount)) return { ok: false, reason: 'invalid_amount' };
    const accId = raw.accId === undefined ? null : raw.accId;
    if (accId !== null && !isNonEmptyStr(accId, PLAN_LIMITS.id)) return { ok: false, reason: 'invalid_accId' };
    const date = raw.date === undefined ? null : raw.date;
    if (date !== null && !isValidYMD(date)) return { ok: false, reason: 'invalid_date' };
    if (date && periodOf(date) !== p) return { ok:false, reason:'date_out_of_period' };
    const nextPay = raw.nextPay === undefined ? null : raw.nextPay;
    if (nextPay !== null && !isValidYMD(nextPay)) return { ok: false, reason: 'invalid_nextPay' };
    const reason = cycleError(raw);
    if (reason) return {ok:false, reason};
    const repeat = typeof raw.repeat === 'boolean' ? raw.repeat : (type !== 'extra');

    const next = normalizePlan(plan);
    const totalCount = Object.keys(next.items).length + Object.values(next.periods).reduce((s, b) => s + Object.keys(b.oneshots || {}).length, 0);
    if (totalCount >= PLAN_LIMITS.items) return { ok: false, reason: 'plan_items_limit' };

    let key = typeof (params.key || raw.key) === 'string' ? String(params.key || raw.key).trim() : '';
    if (key) {
      if (key.length > PLAN_LIMITS.key) return { ok: false, reason: 'invalid_key' };
      const b = next.periods[p];
      if (next.items[key] || (b && b.oneshots && b.oneshots[key])) {
        return { ok: false, reason: 'duplicate_key' };
      }
    } else {
      key = makeItemKey(next, p, type === 'extra' ? 'ex' : 'u');
    }

    const undoEntries = [];
    const seenSlots = new Set();
    if (repeat) {
      captureUndoSlot(undoEntries, seenSlots, next, 'base', null, key);
      next.items[key] = {
        key,
        name: raw.name.trim(),
        accId,
        amount: raw.amount,
        cycle: raw.cycle || 'm',
        anchorDate: raw.anchorDate || date,
        type,
        date,
        day: Number.isInteger(raw.day) ? raw.day : (parseYMD(date || raw.anchorDate)?.d || null),
        repeat: true,
        off: Boolean(raw.off),
        nextPay,
        phoneEditedNextPay: Boolean(nextPay),
        startPeriod: raw.startPeriod === null ? null : p,
        source: 'phone',
        since: {},
        phoneEdited: true,
        phoneEditedFrom: p
      };
    } else {
      const bucket = ensurePeriodBucket(next, p);
      captureUndoSlot(undoEntries, seenSlots, next, 'oneshot', p, key);
      bucket.oneshots[key] = {
        key,
        name: raw.name.trim(),
        accId,
        amount: raw.amount,
        cycle: raw.cycle || 'm',
        anchorDate: raw.anchorDate || date,
        date,
        period: p,
        type,
        repeat: false,
        off: Boolean(raw.off),
        paid: Boolean(raw.paid),
        source: 'phone',
        phoneEdited: true
      };
    }

    const nowIso = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : '';
    next.lastUndo = { id: 'u_' + Date.now().toString(36) + '_' + (++_keySeq), op: OPS.ADD, at: nowIso, entries: undoEntries };
    next.updatedAt = nowIso;
    annotateMaybeDupForPeriod(next, p);
    return { ok: true, plan: next, key, period: p };
  }

  function setOff(plan, params, opts) {
    if (!isPlainObject(params)) return { ok: false, reason: 'invalid_params' };
    const off = params.off !== undefined ? Boolean(params.off) : true;
    const res = editItem(plan, {
      key: params.key,
      period: params.period,
      scope: params.scope || SCOPES.ONLY,
      patch: { off }
    }, opts);
    if (res.ok && res.plan.lastUndo) res.plan.lastUndo.op = OPS.SET_OFF;
    return res;
  }

  function batchMoveAccount(plan, params, opts) {
    if (!isPlainObject(params) || !Array.isArray(params.keys) || params.keys.length === 0) {
      return { ok: false, reason: 'invalid_params' };
    }
    const p = periodOf(params.period);
    if (!p) return { ok: false, reason: 'invalid_period' };
    const accId = params.accId === undefined ? null : params.accId;
    if (accId !== null && !isNonEmptyStr(accId, PLAN_LIMITS.id)) return { ok: false, reason: 'invalid_accId' };
    const scope = normalizeScope(params.scope);

    const next = normalizePlan(plan);
    const undoEntries = [];
    const seenSlots = new Set();
    const moved = [];
    for (const rawKey of params.keys) {
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!key) continue;
      const r = applyEditToItemMutable(next, key, p, scope, { accId }, undoEntries, seenSlots);
      if (r.ok) moved.push(key);
    }
    if (moved.length === 0) return { ok: false, reason: 'no_items_moved' };

    const nowIso = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : '';
    next.lastUndo = { id: 'u_' + Date.now().toString(36) + '_' + (++_keySeq), op: OPS.BATCH_MOVE, at: nowIso, entries: undoEntries };
    next.updatedAt = nowIso;
    annotateMaybeDupForPeriod(next, p);
    return { ok: true, plan: next, moved, period: p, accId, scope };
  }

  function batchSetOff(plan, params, opts) {
    if (!isPlainObject(params) || !Array.isArray(params.keys) || params.keys.length === 0) {
      return { ok: false, reason: 'invalid_params' };
    }
    const p = periodOf(params.period);
    if (!p) return { ok: false, reason: 'invalid_period' };
    const off = params.off !== undefined ? Boolean(params.off) : true;
    const scope = normalizeScope(params.scope);

    const next = normalizePlan(plan);
    const undoEntries = [];
    const seenSlots = new Set();
    const updated = [];
    for (const rawKey of params.keys) {
      const key = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!key) continue;
      const r = applyEditToItemMutable(next, key, p, scope, { off }, undoEntries, seenSlots);
      if (r.ok) updated.push(key);
    }
    if (updated.length === 0) return { ok: false, reason: 'no_items_updated' };

    const nowIso = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : '';
    next.lastUndo = { id: 'u_' + Date.now().toString(36) + '_' + (++_keySeq), op: OPS.BATCH_OFF, at: nowIso, entries: undoEntries };
    next.updatedAt = nowIso;
    annotateMaybeDupForPeriod(next, p);
    return { ok: true, plan: next, updated, period: p, off, scope };
  }

  function undo(plan, opts) {
    const next = normalizePlan(plan);
    const rec = next.lastUndo;
    if (!isPlainObject(rec) || !Array.isArray(rec.entries) || rec.entries.length === 0) {
      return { ok: false, reason: 'nothing_to_undo', plan: next };
    }
    const touchedPeriods = new Set();
    // 역순 복원
    for (let i = rec.entries.length - 1; i >= 0; i--) {
      const e = rec.entries[i];
      if (!e || typeof e.key !== 'string') continue;
      if (e.target === 'base') {
        if (e.prev === null || e.prev === undefined) delete next.items[e.key];
        else next.items[e.key] = clone(e.prev);
      } else if (e.target === 'override' && isValidPeriod(e.period)) {
        touchedPeriods.add(e.period);
        const bucket = ensurePeriodBucket(next, e.period);
        if (e.prev === null || e.prev === undefined) delete bucket.overrides[e.key];
        else bucket.overrides[e.key] = clone(e.prev);
      } else if (e.target === 'oneshot' && isValidPeriod(e.period)) {
        touchedPeriods.add(e.period);
        const bucket = ensurePeriodBucket(next, e.period);
        if (e.prev === null || e.prev === undefined) delete bucket.oneshots[e.key];
        else bucket.oneshots[e.key] = clone(e.prev);
      }
    }
    const undoneOp = rec.op || '';
    next.lastUndo = null;
    next.updatedAt = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : next.updatedAt;
    for (const tp of touchedPeriods) annotateMaybeDupForPeriod(next, tp);
    return { ok: true, plan: next, undoneOp };
  }

  function upsertAccount(plan, params, opts) {
    if (!isPlainObject(params) || !isNonEmptyStr(params.id, PLAN_LIMITS.id) || !isNonEmptyStr(params.name, PLAN_LIMITS.name)) {
      return { ok: false, reason: 'invalid_account' };
    }
    const next = normalizePlan(plan);
    if (!next.accounts[params.id] && Object.keys(next.accounts).length >= PLAN_LIMITS.accounts) {
      return { ok: false, reason: 'plan_accounts_limit' };
    }
    const appAccounts = opts && Array.isArray(opts.appAccounts) ? opts.appAccounts : null;
    const prevAcc = next.accounts[params.id] || null;
    const appAccIdx = params.appAccIdx === undefined && prevAcc ? prevAcc.appAccIdx :
      Number.isInteger(params.appAccIdx) && params.appAccIdx >= 0 ? params.appAccIdx : null;
    next.accounts[params.id] = {
      id: params.id,
      name: params.name.trim(),
      appAccIdx,
      manualLink: params.appAccIdx === undefined ? !!(prevAcc && prevAcc.manualLink) : appAccIdx !== null,
      shared: params.shared !== undefined ? Boolean(params.shared) : Boolean(prevAcc && prevAcc.shared),
      source: 'phone',
      phoneEdited: true,
      phoneEditedShared: params.shared !== undefined ? true : Boolean(prevAcc && prevAcc.phoneEditedShared)
    };
    if (!next.accountOrder.includes(params.id)) next.accountOrder.push(params.id);
    if (appAccounts) linkAccounts(next, appAccounts);
    next.updatedAt = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : next.updatedAt;
    return { ok: true, plan: next, id: params.id };
  }

  function upsertIncome(plan, params, opts) {
    if (!isPlainObject(params)) return { ok: false, reason: 'invalid_income' };
    const p = periodOf(params.period);
    if (!p) return { ok: false, reason: 'invalid_period' };
    if (!isNonEmptyStr(params.name, PLAN_LIMITS.name) || !isNonNegInt(params.amount)) {
      return { ok: false, reason: 'invalid_income_fields' };
    }
    const accId = params.accId === undefined ? null : params.accId;
    if (accId !== null && !isNonEmptyStr(accId, PLAN_LIMITS.id)) return { ok: false, reason: 'invalid_accId' };
    const date = params.date === undefined ? null : params.date;
    if (date !== null && !isValidYMD(date)) return { ok: false, reason: 'invalid_date' };

    const next = normalizePlan(plan);
    const bucket = ensurePeriodBucket(next, p);
    const key = isNonEmptyStr(params.key, PLAN_LIMITS.key) ? params.key.trim() : makeItemKey(next, p, 'inc');
    if (!bucket.income[key] && Object.keys(bucket.income).length >= PLAN_LIMITS.income) {
      return { ok: false, reason: 'plan_income_limit' };
    }
    bucket.income[key] = {
      key,
      name: params.name.trim(),
      accId,
      amount: params.amount,
      date,
      period: p,
      done: Boolean(params.done),
      source: 'phone',
      phoneEdited: true
    };
    next.updatedAt = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : next.updatedAt;
    return { ok: true, plan: next, key, period: p };
  }

  function applyOp(plan, opSpec, opts) {
    if (!isPlainObject(opSpec) || typeof opSpec.op !== 'string') return { ok: false, reason: 'invalid_op' };
    const v = isPlainObject(opSpec.value) ? opSpec.value : {};
    switch (opSpec.op) {
      case OPS.EDIT: return editItem(plan, v, opts);
      case OPS.ADD: return addItem(plan, v, opts);
      case OPS.SET_OFF: return setOff(plan, v, opts);
      case OPS.BATCH_MOVE: return batchMoveAccount(plan, v, opts);
      case OPS.BATCH_OFF: return batchSetOff(plan, v, opts);
      case OPS.UNDO: return undo(plan, opts);
      case OPS.UPSERT_ACCOUNT: return upsertAccount(plan, v, opts);
      case OPS.UPSERT_INCOME: return upsertIncome(plan, v, opts);
      default: return { ok: false, reason: 'unknown_plan_op:' + opSpec.op };
    }
  }

  // ── 6. 받은 자료 `plan` 칸 병합 (폰 수정·제외 보호 · 중복 멱등 · maybeDup 표시) ──
  function mergeFeedPlan(currentPlan, feedPlan, appAccounts, opts) {
    const chk = validateFeedPlan(feedPlan);
    if (!chk.ok) return { ok: false, reason: chk.reason, plan: currentPlan };

    const next = normalizePlan(currentPlan);
    for (const fa of feedPlan.accounts) {
      const existing = next.accounts[fa.id];
      if (!existing) {
        next.accounts[fa.id] = {
          id: fa.id,
          name: fa.name,
          appAccIdx: null,
          manualLink: false,
          shared: Boolean(fa.shared),
          source: 'feed',
          phoneEdited: false,
          phoneEditedShared: false
        };
      } else {
        next.accounts[fa.id] = Object.assign({}, existing, {
          name: existing.phoneEdited ? existing.name : fa.name,
          shared: (existing.phoneEdited && existing.phoneEditedShared)
            ? Boolean(existing.shared)
            : (fa.shared !== undefined ? Boolean(fa.shared) : Boolean(existing.shared))
        });
      }
      if (!next.accountOrder.includes(fa.id)) next.accountOrder.push(fa.id);
    }

    const mapped = linkAccounts(next, appAccounts);

    const touchedPeriods = new Set();
    // 기간 오름차순으로 정렬해 같은 key의 최신 기간이 자연스럽게 반영되도록 함
    const sortedItems = feedPlan.items.filter(it => !cycleError(it)).sort((a, b) => a.period.localeCompare(b.period));
    const earliestFeedPeriod = sortedItems.length ? sortedItems[0].period : null;

    for (const fi of sortedItems) {
      const p = fi.period;
      touchedPeriods.add(p);
      const bucket = ensurePeriodBucket(next, p);

      if (fi.repeat) {
        const base = next.items[fi.key];
        const ov = bucket.overrides[fi.key];
        const baseEditedForPeriod = Boolean(base && base.phoneEdited && (!base.phoneEditedFrom || p >= base.phoneEditedFrom));
        const ovEdited = Boolean(ov && ov.phoneEdited);
        if (!baseEditedForPeriod && !ovEdited) {
          const fields = {
            name: fi.name, accId: fi.accId, amount: fi.amount, type: fi.type,
            date: fi.date || null, nextPay: fi.nextPay || null,
            cycle: fi.cycle || 'm', anchorDate: fi.anchorDate || fi.date || null
          };
          const day = parseYMD(fields.date || fields.nextPay || fields.anchorDate);
          if (!base) {
            next.items[fi.key] = {
              ...fields, key:fi.key, day:day ? day.d : null, repeat:true, off:false,
              startPeriod: p > earliestFeedPeriod ? p : null, source:'feed', since:{},
              phoneEdited:false, phoneEditedNextPay:false, feedPeriod:p
            };
          } else {
            // 기본값은 자료가 없는 기간으로만 전파한다. 늦게 도착한 과거 행은 최신 기본값을 바꾸지 않는다.
            if (!base.feedPeriod || p >= base.feedPeriod) {
              Object.assign(base, fields, {day:day ? day.d : null, feedPeriod:p});
            }
            if (base.startPeriod && p < base.startPeriod) base.startPeriod = p;
          }
          // 첫 행도 예외 없이 한 기간의 모든 값을 보관한다.
          bucket.overrides[fi.key] = {
            ...ov, ...fields, off:fi.off,
            paid:ov && ov.phoneEditedPaid ? ov.paid : fi.paid
          };
        }
      } else {
        // repeat: false (추가 지출 등 그 기간 전용 항목)
        const existing = bucket.oneshots[fi.key];
        if (!existing) {
          bucket.oneshots[fi.key] = {
            key: fi.key,
            name: fi.name,
            accId: fi.accId,
            amount: fi.amount,
            date: fi.date || null,
            cycle: fi.cycle || 'm',
            anchorDate: fi.anchorDate || fi.date || null,
            period: p,
            type: fi.type,
            repeat: false,
            off: Boolean(fi.off),
            paid: Boolean(fi.paid),
            source: 'feed',
            phoneEdited: false
          };
        } else if (!existing.phoneEdited) {
          existing.name = fi.name;
          existing.accId = fi.accId;
          existing.amount = fi.amount;
          existing.date = fi.date || null;
          existing.type = fi.type;
          existing.cycle = fi.cycle || 'm';
          existing.anchorDate = fi.anchorDate || fi.date || null;
          if (!(existing.off === true && existing.phoneEditedOff)) {
            existing.off = Boolean(fi.off);
          }
          if (!existing.phoneEditedPaid) existing.paid = Boolean(fi.paid);
        } else if (existing.off === true) {
          // 폰에서 뺀 항목은 되살아나지 않는다
          existing.off = true;
        }
      }
    }

    // 들어올 돈(income) 병합
    const incList = Array.isArray(feedPlan.income) ? feedPlan.income : [];
    for (const inc of incList) {
      touchedPeriods.add(inc.period);
      const bucket = ensurePeriodBucket(next, inc.period);
      const existing = bucket.income[inc.key];
      if (!existing || !existing.phoneEdited) {
        bucket.income[inc.key] = {
          key: inc.key,
          name: inc.name,
          accId: inc.accId,
          amount: inc.amount,
          date: inc.date || null,
          period: inc.period,
          done: Boolean(inc.done),
          source: 'feed',
          phoneEdited: false
        };
      }
    }

    for (const tp of touchedPeriods) annotateMaybeDupForPeriod(next, tp);

    next.feedFetchedAt = String(feedPlan.fetchedAt || '');
    next.updatedAt = (opts && typeof opts.nowIso === 'string') ? opts.nowIso : next.updatedAt;
    return { ok: true, plan: next, mappedAccounts: mapped, rejectedItems:chk.rejectedItems };
  }

  // ── 7. compute(plan, period, balances) ──
  function lookupRawBalance(balances, accId, appAccIdx) {
    if (balances === null || balances === undefined) return undefined;
    if (Array.isArray(balances)) {
      if (Number.isInteger(appAccIdx) && appAccIdx >= 0 && appAccIdx < balances.length) {
        const entry = balances[appAccIdx];
        if (entry && typeof entry === 'object') return entry.bal;
        return entry;
      }
      return undefined;
    }
    if (typeof balances === 'object') {
      if (accId !== null && Object.prototype.hasOwnProperty.call(balances, accId)) {
        return balances[accId];
      }
    }
    return undefined;
  }

  function compute(plan, period, balances) {
    const rng = periodRange(period);
    if (!rng) return null;
    const p = rng.period;
    // 옛 저장본을 여는 화면이 앱 통장 목록을 계산 시점에 처음 넘길 수도 있다.
    const namedBalances = Array.isArray(balances) && balances.some(a => a && (a.n || a.name));
    const safePlan = namedBalances ? normalizePlan(plan,balances) : (isPlainObject(plan) ? plan : createEmptyPlan());
    const resolved = resolveItems(safePlan, p);

    // 통장 버킷 준비 (정의된 순서 유지 + 항목에만 있는 accId + 통장 미정)
    const bucketMap = new Map();
    const accOrder = [];
    const ensureBucket = (id, name, appAccIdx, shared) => {
      const k = id === null ? '__unassigned__' : id;
      if (!bucketMap.has(k)) {
        bucketMap.set(k, {
          id,
          name,
          appAccIdx,
          shared: Boolean(shared),
          activeItems: [],
          skippedItems: []
        });
        accOrder.push(k);
      }
      return bucketMap.get(k);
    };

    const definedAccs = isPlainObject(safePlan.accounts) ? safePlan.accounts : {};
    const orderSrc = Array.isArray(safePlan.accountOrder) && safePlan.accountOrder.length
      ? safePlan.accountOrder
      : Object.keys(definedAccs);
    for (const id of orderSrc) {
      const a = definedAccs[id];
      if (!a) continue;
      ensureBucket(id, a.name || id, Number.isInteger(a.appAccIdx) ? a.appAccIdx : null, Boolean(a.shared));
    }
    for (const id of Object.keys(definedAccs)) {
      const a = definedAccs[id];
      if (!a) continue;
      ensureBucket(id, a.name || id, Number.isInteger(a.appAccIdx) ? a.appAccIdx : null, Boolean(a.shared));
    }

    for (const it of resolved.items) {
      const hasDef = it.accId !== null && definedAccs[it.accId];
      const b = it.accId === null
        ? ensureBucket(null, '통장 미정', null, false)
        : ensureBucket(
            it.accId,
            hasDef ? (definedAccs[it.accId].name || it.accId) : it.accId,
            hasDef && Number.isInteger(definedAccs[it.accId].appAccIdx) ? definedAccs[it.accId].appAccIdx : null,
            hasDef ? Boolean(definedAccs[it.accId].shared) : false
          );
      if (it.off) b.skippedItems.push(it);
      else b.activeItems.push(it);
    }

    let totalNeed = 0;
    let totalBudget = 0;
    let totalPaid = 0;
    let totalHave = 0;
    let totalMore = 0;
    let totalExtra = 0;
    let totalSkipped = 0;
    let unknownBalanceCount = 0;

    const accounts = [];
    for (const bk of accOrder) {
      const b = bucketMap.get(bk);
      let accBudget = 0;
      let accPaid = 0;
      let accNeed = 0;
      let accExtra = 0;
      let accSkipped = 0;

      for (const it of b.activeItems) {
        accBudget += it.amount;
        if (it.paid) accPaid += it.amount;
        else accNeed += it.amount;
        if (it.type === 'extra') accExtra += it.amount;
      }
      for (const it of b.skippedItems) {
        accSkipped += it.amount;
      }

      const rawBal = b.id === null ? undefined : lookupRawBalance(balances, b.id, b.appAccIdx);
      const isKnown = typeof rawBal === 'number' && Number.isFinite(rawBal);
      let balanceStatus = 'unknown';
      let balanceLabel = '모름';
      let balance = null;
      let effectiveBalance = 0;

      if (isKnown) {
        balance = Math.round(rawBal);
        if (balance < 0) {
          balanceStatus = 'negative';
          balanceLabel = '0';
          effectiveBalance = 0;
        } else {
          balanceStatus = 'ok';
          balanceLabel = '';
          effectiveBalance = balance;
        }
      } else {
        unknownBalanceCount++;
      }

      // 함께 쓰는 통장(shared): 잔액은 보이되 '이미 있는 돈'에 세지 않고, 넣기로 한 금액 전부 '더 넣을 돈'
      // 일반 통장: 통장별 '있는 돈'은 그 통장에 필요한 금액까지만 센다
      const effForHave = b.shared ? 0 : effectiveBalance;
      const have = Math.min(effForHave, accNeed);
      const surplus = Math.max(0, effForHave - accNeed);
      const more = Math.max(0, accNeed - have);
      const pct = accNeed > 0 ? Math.round((have / accNeed) * 100) : (accBudget > 0 ? 100 : 0);
      const pct1 = accNeed > 0 ? round1((have / accNeed) * 100) : (accBudget > 0 ? 100 : 0);

      // 다음 예정(시작 전·날짜까지 쉬기·이번 달만 쉼 등) 중 가장 빠른 예정 1건
      let nextScheduled = null;
      const futureCandidates = b.skippedItems
        .filter(it => it.repeat && it.reason !== 'stopped' && it.nextPayDate && it.amount > 0)
        .sort((x, y) => String(x.nextPayDate).localeCompare(String(y.nextPayDate)));
      if (futureCandidates.length > 0) {
        const fc = futureCandidates[0];
        nextScheduled = {
          key: fc.key,
          name: fc.name,
          date: fc.nextPayDate,
          amount: fc.amount,
          skipReason: fc.skipReason
        };
      }

      accounts.push({
        id: b.id,
        name: b.name,
        appAccIdx: b.appAccIdx,
        shared: Boolean(b.shared),
        balance,
        balanceKnown: isKnown,
        balanceStatus,
        balanceLabel,
        effectiveBalance: effForHave,
        need: accNeed,
        budgetTotal: accBudget,
        paidTotal: accPaid,
        have,
        surplus,
        more,
        pct,
        pct1,
        extraTotal: accExtra,
        skippedTotal: accSkipped,
        nextScheduled,
        items: b.activeItems,
        skippedItems: b.skippedItems
      });

      totalNeed += accNeed;
      totalBudget += accBudget;
      totalPaid += accPaid;
      totalHave += have;
      totalMore += more;
      totalExtra += accExtra;
      totalSkipped += accSkipped;
    }

    // 들어올 돈: 절대 have/more/need에 섞지 않고 따로 계산
    let incTotal = 0;
    let incPending = 0;
    let incDone = 0;
    for (const inc of resolved.income) {
      incTotal += inc.amount;
      if (inc.done) incDone += inc.amount;
      else incPending += inc.amount;
    }

    const totalPct = totalNeed > 0 ? Math.round((totalHave / totalNeed) * 100) : (totalBudget > 0 ? 100 : 0);
    const totalPct1 = totalNeed > 0 ? round1((totalHave / totalNeed) * 100) : (totalBudget > 0 ? 100 : 0);

    return {
      period: p,
      range: rng,
      need: totalNeed,
      budgetTotal: totalBudget,
      paidTotal: totalPaid,
      have: totalHave,
      more: totalMore,
      pct: totalPct,
      pct1: totalPct1,
      extraTotal: totalExtra,
      skippedTotal: totalSkipped,
      skippedItems: resolved.skippedItems,
      income: {
        total: incTotal,
        pendingTotal: incPending,
        doneTotal: incDone,
        items: resolved.income
      },
      unknownBalanceCount,
      accounts
    };
  }

  // ── 8. usage(plan, period, spentByKey, today) ──
  function usage(plan, period, spentByKey, today) {
    const rng = periodRange(period);
    if (!rng) return null;
    const p = rng.period;
    const resolved = resolveItems(plan, p);
    const spentMap = isPlainObject(spentByKey) ? spentByKey : {};

    const validToday = isValidYMD(today) ? today.trim() : null;
    let elapsedDays = 0;
    let remainingDays = rng.days;
    if (validToday) {
      const d = diffDays(rng.start, validToday);
      if (d <= 0) {
        elapsedDays = 0;
        remainingDays = rng.days;
      } else if (d >= rng.days) {
        elapsedDays = rng.days;
        remainingDays = 0;
      } else {
        elapsedDays = d;
        remainingDays = rng.days - d;
      }
    }
    const elapsedPct = rng.days > 0 ? Math.round((elapsedDays / rng.days) * 100) : 0;
    const elapsedPct1 = rng.days > 0 ? round1((elapsedDays / rng.days) * 100) : 0;

    let spendBudget = 0;
    let spendSpent = 0;
    const spendItems = [];

    let fixedTotalCount = 0;
    let fixedPaidCount = 0;
    let fixedTotalAmt = 0;
    let fixedPaidAmt = 0;
    const fixedItems = [];

    let extraCount = 0;
    let extraPaidCount = 0;
    let extraTotalAmt = 0;
    const extraItems = [];

    for (const it of resolved.activeItems) {
      if (it.type === 'spend') {
        const rawSpent = spentMap[it.key];
        const s = (typeof rawSpent === 'number' && Number.isFinite(rawSpent) && rawSpent > 0) ? Math.round(rawSpent) : 0;
        const b = it.amount;
        spendBudget += b;
        spendSpent += s;
        if (b === 0) {
          spendItems.push({
            key: it.key,
            name: it.name,
            accId: it.accId,
            budget: 0,
            spent: s,
            noBudget: true,
            status: 'no_budget',
            label: '예산 없음',
            pct: null,
            pct1: null,
            remaining: 0,
            perDay: 0
          });
        } else {
          const rem = b - s;
          spendItems.push({
            key: it.key,
            name: it.name,
            accId: it.accId,
            budget: b,
            spent: s,
            noBudget: false,
            status: s > b ? 'over' : 'ok',
            label: null,
            pct: Math.round((s / b) * 100),
            pct1: round1((s / b) * 100),
            remaining: rem,
            perDay: (remainingDays > 0 && rem > 0) ? Math.floor(rem / remainingDays) : 0
          });
        }
      } else if (it.type === 'fixed') {
        fixedTotalCount++;
        fixedTotalAmt += it.amount;
        if (it.paid) {
          fixedPaidCount++;
          fixedPaidAmt += it.amount;
        }
        fixedItems.push({
          key: it.key,
          name: it.name,
          accId: it.accId,
          amount: it.amount,
          date: it.date,
          paid: Boolean(it.paid)
        });
      } else if (it.type === 'extra') {
        extraCount++;
        extraTotalAmt += it.amount;
        if (it.paid) extraPaidCount++;
        extraItems.push({
          key: it.key,
          name: it.name,
          accId: it.accId,
          amount: it.amount,
          date: it.date,
          paid: Boolean(it.paid)
        });
      }
    }

    const spendNoBudget = spendBudget === 0;
    const spendRemaining = spendNoBudget ? 0 : (spendBudget - spendSpent);
    const spendPerDay = (!spendNoBudget && remainingDays > 0 && spendRemaining > 0)
      ? Math.floor(spendRemaining / remainingDays)
      : 0;

    return {
      period: p,
      range: rng,
      today: validToday,
      days: rng.days,
      elapsedDays,
      remainingDays,
      elapsedPct,
      elapsedPct1,
      spend: {
        budget: spendBudget,
        spent: spendSpent,
        noBudget: spendNoBudget,
        label: spendNoBudget ? '예산 없음' : null,
        pct: spendNoBudget ? null : Math.round((spendSpent / spendBudget) * 100),
        pct1: spendNoBudget ? null : round1((spendSpent / spendBudget) * 100),
        remaining: spendRemaining,
        perDay: spendPerDay,
        items: spendItems
      },
      fixed: {
        totalCount: fixedTotalCount,
        paidCount: fixedPaidCount,
        unpaidCount: fixedTotalCount - fixedPaidCount,
        totalAmount: fixedTotalAmt,
        paidAmount: fixedPaidAmt,
        unpaidAmount: fixedTotalAmt - fixedPaidAmt,
        label: `${fixedTotalCount}건 중 ${fixedPaidCount}건 나감`,
        items: fixedItems
      },
      extra: {
        count: extraCount,
        paidCount: extraPaidCount,
        totalAmount: extraTotalAmt,
        items: extraItems
      }
    };
  }

  // ── 9. 리듀서(PATCH_FIELDS)용 델타 명령 생성 도우미 ──
  function makeEditChange(params) {
    const key = String((params && params.key) || '').trim();
    return {
      path: 'budgetPlan.item.' + key,
      op: OPS.EDIT,
      value: {
        key,
        period: params && params.period,
        scope: normalizeScope(params && params.scope),
        patch: clone((params && params.patch) || {})
      }
    };
  }

  function makeAddChange(params) {
    const item = clone((params && params.item) || {});
    const key = String((params && params.key) || item.key || '').trim() || ('u_' + Date.now().toString(36) + '_' + (++_keySeq).toString(36) + '_' + Math.random().toString(36).slice(2, 6));
    return {
      path: 'budgetPlan.item.' + key,
      op: OPS.ADD,
      value: {
        key,
        period: params && params.period,
        item
      }
    };
  }

  function makeSetOffChange(params) {
    const key = String((params && params.key) || '').trim();
    return {
      path: 'budgetPlan.item.' + key,
      op: OPS.SET_OFF,
      value: {
        key,
        period: params && params.period,
        off: params && params.off !== undefined ? Boolean(params.off) : true,
        scope: normalizeScope(params && params.scope)
      }
    };
  }

  function makeBatchMoveChange(params) {
    return {
      path: 'budgetPlan.batch',
      op: OPS.BATCH_MOVE,
      value: {
        keys: Array.isArray(params && params.keys) ? params.keys.slice() : [],
        period: params && params.period,
        accId: params && params.accId !== undefined ? params.accId : null,
        scope: normalizeScope(params && params.scope)
      }
    };
  }

  function makeBatchOffChange(params) {
    return {
      path: 'budgetPlan.batch',
      op: OPS.BATCH_OFF,
      value: {
        keys: Array.isArray(params && params.keys) ? params.keys.slice() : [],
        period: params && params.period,
        off: params && params.off !== undefined ? Boolean(params.off) : true,
        scope: normalizeScope(params && params.scope)
      }
    };
  }

  function makeUndoChange() {
    return {
      path: 'budgetPlan.undo',
      op: OPS.UNDO,
      value: {}
    };
  }

  function makeUpsertAccountChange(params) {
    const id = String((params && params.id) || '').trim();
    return {
      path: 'budgetPlan.account.' + id,
      op: OPS.UPSERT_ACCOUNT,
      value: clone(params || {})
    };
  }

  function makeUpsertIncomeChange(params) {
    const key = String((params && params.key) || '').trim() || ('inc_' + Date.now().toString(36) + '_' + (++_keySeq).toString(36));
    return {
      path: 'budgetPlan.income.' + key,
      op: OPS.UPSERT_INCOME,
      value: Object.assign({}, clone(params || {}), { key })
    };
  }

  return {
    PLAN_VER,
    ITEM_TYPES,
    PLAN_LIMITS,
    SCOPES,
    OPS,
    isLeapYear,
    daysInMonth,
    parseYMD,
    isValidYMD,
    isValidPeriod,
    formatYMD,
    diffDays,
    periodOf,
    prevPeriod,
    nextPeriod,
    prev: prevPeriod,
    next: nextPeriod,
    periodRange,
    dateInPeriod,
    normName,
    mapPlanAccounts,
    createEmptyPlan,
    normalizePlan,
    validateFeedPlan,
    validateStoredPlan,
    resolveItems,
    matchPayment,
    defaultSpendItems,
    editItem,
    addItem,
    setOff,
    batchMoveAccount,
    batchSetOff,
    undo,
    upsertAccount,
    upsertIncome,
    applyOp,
    mergeFeedPlan,
    compute,
    usage,
    makeEditChange,
    makeAddChange,
    makeSetOffChange,
    makeBatchMoveChange,
    makeBatchOffChange,
    makeUndoChange,
    makeUpsertAccountChange,
    makeUpsertIncomeChange
  };
});
