// HB 은행앱 계산 엔진 — finance\tools\카드계산\card_calc.py 와 원 단위·소수 첫째 자리까지 동일한 순수 함수
// 주의: 이 파일에는 개인 돈 숫자를 절대 넣지 않는다(계산 규칙만 포함).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HBCalc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ACC_ORDER = [
    '카카오 메인',
    '담배와 공부',
    '방귀통장',
    '토스',
    '국민은행',
    '빠져나갈 돈',
    '작업 통장'
  ];

  function isInt(v) {
    return typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === v;
  }

  function sumObj(obj, errors, label) {
    if (!obj || typeof obj !== 'object') return 0;
    let s = 0;
    for (const [k, v] of Object.entries(obj)) {
      if (!isInt(v)) {
        errors.push(`${label} 정수 아님: ${k}=${v}`);
        return NaN;
      }
      s += v;
    }
    return s;
  }

  function parseYMD(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  }

  function diffDays(a, b) {
    const ua = parseYMD(a), ub = parseYMD(b);
    if (ua === null || ub === null) return null;
    return Math.round((ub - ua) / 86400000);
  }

  function makeValidDate(y, m, d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function round1(x) {
    // Python round(x, 1) 과 동일하게 소수 첫째 자리 반올림
    return Math.round(x * 10) / 10;
  }

  /**
   * card_calc.py 와 동일한 계산 및 자체 검산 수행
   * @param {object} B 기준 구조 { 통장순서?: string[], 한달기준: { [acc]: { [item]: number } } }
   * @param {object} M 이번달 입력 { 클로드_포함?: boolean, 이미나감?: {}, 추가필요?: {}, 이미채움?: {}, 들어올돈_이번달?: {}, 검산_기대값?: {} }
   * @param {object} [bubbleIn] 말풍선 입력(선택)
   */
  function cardCalc(B, M, bubbleIn) {
    const errors = [];
    const base = B || {};
    const month = M || {};
    const order = Array.isArray(base.통장순서) && base.통장순서.length === 7 ? base.통장순서 : ACC_ORDER;
    const stdAll = base.한달기준 || {};
    const includeClaude = month.클로드_포함 !== undefined ? Boolean(month.클로드_포함) : true;

    const rows = [];
    let tot_std = 0, tot_paid = 0, tot_extra = 0, tot_filled = 0, tot_need = 0;

    for (const acc of order) {
      const rawItems = Object.assign({}, stdAll[acc] || {});
      const items = {};
      for (const [k, v] of Object.entries(rawItems)) {
        if (!isInt(v)) errors.push(`기준 정수 아님: ${acc}/${k}`);
        items[k] = (acc === '작업 통장' && !includeClaude) ? 0 : v;
      }

      const paidMap = (month.이미나감 && month.이미나감[acc]) || {};
      const extraMap = (month.추가필요 && month.추가필요[acc]) || {};
      const filledMap = (month.이미채움 && month.이미채움[acc]) || {};

      // card_calc.py 21~22줄: 이미나감 항목과 금액이 기준 항목과 정확히 같아야 함
      for (const [k, v] of Object.entries(paidMap)) {
        if (!(k in items) || items[k] !== v) {
          errors.push(`이미나감 항목 불일치: ${acc}/${k}`);
        }
      }

      const std = sumObj(items, errors, `${acc}:기준`);
      const paid = sumObj(paidMap, errors, `${acc}:이미나감`);
      const extra = sumObj(extraMap, errors, `${acc}:추가필요`);
      const filled = sumObj(filledMap, errors, `${acc}:이미채움`);

      const raw = std - paid + extra - filled;
      const need = Math.max(raw, 0);
      const surplus = raw < 0 ? -raw : 0;

      rows.push({ acc, items, std, paid, extra, filled, raw, need, surplus });
      tot_std += std;
      tot_paid += paid;
      tot_extra += extra;
      tot_filled += filled;
      tot_need += need;
    }

    const inc = sumObj(month.들어올돈_이번달 || {}, errors, '들어올돈_이번달');
    const short = tot_need - inc;

    // 자체 검산: 항목 합 = 통장 합, 통장 필요 합 = 전체 필요 합, 기대값 일치
    const sumRowNeed = rows.reduce((s, r) => s + r.need, 0);
    const sumRowStd = rows.reduce((s, r) => s + r.std, 0);
    if (!isInt(tot_need) || tot_need !== sumRowNeed) errors.push('통장 필요 합계 불일치');
    if (!isInt(tot_std) || tot_std !== sumRowStd) errors.push('통장 기준 합계 불일치');
    if (!isInt(short)) errors.push('모자람 정수 아님');

    const exp = month.검산_기대값 || {};
    if (exp.필요합계 !== undefined && exp.필요합계 !== tot_need) {
      errors.push(`기대 필요합계 불일치: 기대 ${exp.필요합계} != 계산 ${tot_need}`);
    }
    if (exp.모자람 !== undefined && exp.모자람 !== short) {
      errors.push(`기대 모자람 불일치: 기대 ${exp.모자람} != 계산 ${short}`);
    }

    const ok = errors.length === 0;
    let bubble = null;

    if (bubbleIn && ok) {
      const today = bubbleIn.오늘;
      const st = bubbleIn.기간_시작, en = bubbleIn.기간_끝;
      const span = diffDays(st, en);
      const days = span !== null ? span + 1 : 30;
      const elapsed = diffDays(st, today);
      const clamped = Math.max(0, Math.min(elapsed !== null ? elapsed : 0, days));
      const past = round1((clamped / days) * 100);

      const accOut = {};
      for (const r of rows) {
        const balRaw = bubbleIn.지금잔액 ? bubbleIn.지금잔액[r.acc] : undefined;
        const bal = (balRaw === undefined || balRaw === null) ? null : balRaw;
        const excl = Boolean(bubbleIn.사용률_제외 && Object.prototype.hasOwnProperty.call(bubbleIn.사용률_제외, r.acc));
        let use = null;
        if (bal !== null && !excl && r.std > 0) {
          use = round1(((r.paid + (r.filled - bal)) / r.std) * 100);
        }
        accOut[r.acc] = {
          기준: r.std,
          이미나감: r.paid,
          이미채움: r.filled,
          남은필요: r.need,
          지금잔액: bal,
          마이너스: bal !== null && bal < 0,
          사용률: use,
          앞선정도_p: use !== null ? round1(use - past) : null,
          다음나갈돈: null
        };
      }

      const [ty, tm] = String(today).split('-').map(Number);
      const nxt = {};
      for (const e of (bubbleIn.나갈돈_일정 || [])) {
        const acc = e.통장;
        let when = null;
        if (e.날짜) {
          when = e.날짜;
        } else if (e.일) {
          const candidates = [
            [ty, tm],
            [ty + (tm === 12 ? 1 : 0), (tm % 12) + 1]
          ];
          for (const [cy, cm] of candidates) {
            const c = makeValidDate(cy, cm, e.일);
            if (c && c >= today) { when = c; break; }
          }
        }
        if (!when || when < today) continue;

        let amt = null;
        if (e.금액_기준항목) {
          const k = e.금액_기준항목;
          const alreadyPaid = month.이미나감 && month.이미나감[acc] && month.이미나감[acc][k] !== undefined && month.이미나감[acc][k] !== null;
          if (alreadyPaid && when <= en) continue;
          amt = (stdAll[acc] || {})[k];
        } else if (e.금액_추가필요항목) {
          amt = month.추가필요 && month.추가필요[acc] ? month.추가필요[acc][e.금액_추가필요항목] : null;
          if (!amt || when > en) continue;
        }
        if (amt === undefined || amt === null) continue;

        if (!nxt[acc] || when < nxt[acc].날짜) {
          nxt[acc] = {
            항목: e.항목,
            날짜: when,
            금액: amt,
            오늘뒤_일: diffDays(today, when)
          };
        }
      }
      for (const [acc, n] of Object.entries(nxt)) {
        if (accOut[acc]) accOut[acc].다음나갈돈 = n;
      }

      const cnt = {};
      for (const [k, lim] of Object.entries(bubbleIn.횟수한도 || {})) {
        const u = bubbleIn.횟수사용 ? bubbleIn.횟수사용[k] : undefined;
        const used = (u === undefined || u === null) ? null : u;
        cnt[k] = { 한도: lim, 사용: used, 남은: used !== null ? lim - used : null };
      }

      const bsAge = bubbleIn.뱅샐파일_마지막날짜 ? diffDays(bubbleIn.뱅샐파일_마지막날짜, today) : null;
      bubble = {
        오늘: today,
        한달일수: days,
        지난날짜비율_pct: past,
        오늘잔액캡처_없음: bubbleIn.오늘잔액_캡처날짜 !== today,
        뱅샐파일_지난일: bsAge,
        뱅샐파일_7일넘게없음: bsAge === null || bsAge > 7,
        통장: accOut,
        횟수: cnt,
        모자람: short
      };
    }

    return {
      ok,
      errors,
      rows,
      tot_std,
      tot_paid,
      tot_extra,
      tot_filled,
      tot_need,
      inc,
      short,
      bubble,
      checkedAt: new Date().toTimeString().slice(0, 5)
    };
  }

  return { ACC_ORDER, cardCalc, round1, diffDays };
});
