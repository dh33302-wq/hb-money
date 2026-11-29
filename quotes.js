// HB 은행앱 무료 지연 시세 조회기 (종목 코드만 GET 조회 · 수량·평단가·돈 숫자는 절대 외부 전송 안 함)
// - 한국 종목(6자리 숫자 코드): 네이버 금융 폴링 JSONP (no-referrer)
// - 미국/해외 종목(영문 티커) + 원/달러 환율(KRW=): CNBC 공개 지연 시세 JSON + ER-API 환율 백업
(function (root) {
  'use strict';

  function cleanCode(raw) {
    return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  }

  function isKoreanCode(code) {
    // 6자리 숫자 또는 A+6자리 또는 끝이 .KS/.KQ 인 국내 종목코드(단축 6자리)
    const c = cleanCode(code).replace(/\.(KS|KQ)$/i, '').replace(/^A(?=\d{6}$)/, '');
    return /^[0-9A-Z]{6}$/.test(c) && /\d{4,}/.test(c);
  }

  function normKoreanCode(code) {
    return cleanCode(code).replace(/\.(KS|KQ)$/i, '').replace(/^A(?=\d{6}$)/, '');
  }

  function nowHM() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function nowYMDHM() {
    const d = new Date();
    const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    return ymd + ' ' + nowHM();
  }

  function fetchNaverJsonp(krCodes) {
    if (!krCodes.length) return Promise.resolve({});
    const uniq = Array.from(new Set(krCodes));
    return new Promise(resolve => {
      const cbName = '__hbKrQuote_' + Date.now() + '_' + Math.floor(Math.random() * 9999);
      const script = document.createElement('script');
      let settled = false;
      const finish = val => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { delete root[cbName]; } catch (_) { root[cbName] = undefined; }
        if (script.parentNode) script.parentNode.removeChild(script);
        resolve(val || {});
      };
      const timer = setTimeout(() => finish({}), 8000);
      root[cbName] = payload => {
        const map = {};
        try {
          const areas = (payload && payload.result && payload.result.areas) || [];
          for (const area of areas) {
            for (const row of (area.datas || [])) {
              const cd = String(row.cd || '').toUpperCase();
              const nv = Number(row.nv);
              const sv = Number(row.sv || row.pcv || 0);
              const crAbs = Math.abs(Number(row.cr || 0));
              const pct = sv > 0 && Number.isFinite(nv) ? (nv < sv ? -crAbs : crAbs) : 0;
              if (cd && Number.isFinite(nv) && nv > 0) {
                map[cd] = {
                  code: cd,
                  name: row.nm || cd,
                  priceKrw: Math.round(nv),
                  currency: 'KRW',
                  changePct: pct,
                  at: nowHM()
                };
              }
            }
          }
        } catch (_) {}
        finish(map);
      };
      script.charset = 'euc-kr';
      script.referrerPolicy = 'no-referrer';
      script.onerror = () => finish({});
      // 주의: 오직 공개 종목코드만 쿼리에 포함 (수량·금액 0건)
      script.src = 'https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:' + encodeURIComponent(uniq.join(',')) + '&_callback=' + cbName;
      document.head.appendChild(script);
    });
  }

  async function fetchFallbackUsdKrw() {
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/USD', { referrerPolicy: 'no-referrer' });
      if (!r.ok) return null;
      const j = await r.json();
      const krw = j && j.rates && Number(j.rates.KRW);
      return Number.isFinite(krw) && krw > 0 ? krw : null;
    } catch (_) {
      return null;
    }
  }

  function detectLeverageFromName(name) {
    const s = String(name || '');
    if (/\b3X\b|3배/i.test(s)) return { kind: '레버리지', lev: 3 };
    if (/\b2X\b|2배/i.test(s)) return { kind: '레버리지', lev: 2 };
    if (/INVERSE|BEAR|인버스|곱버스/i.test(s)) return { kind: '인버스', lev: /\b2X\b|곱버스/i.test(s) ? 2 : 1 };
    return null;
  }

  async function fetchUsAndFxQuotes(usCodes) {
    if (!usCodes.length) return { quotes: {}, usdKrw: null };
    const uniq = Array.from(new Set(usCodes.map(cleanCode).filter(Boolean)));
    const symbols = uniq.concat(['KRW=']).join('|');
    const url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=' +
      encodeURIComponent(symbols) + '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';

    let rawList = [];
    try {
      const r = await fetch(url, { referrerPolicy: 'no-referrer' });
      if (r.ok) {
        const j = await r.json();
        const fq = j && j.FormattedQuoteResult && j.FormattedQuoteResult.FormattedQuote;
        rawList = Array.isArray(fq) ? fq : (fq ? [fq] : []);
      }
    } catch (_) {}

    let usdKrw = null;
    for (const q of rawList) {
      if (q && q.symbol === 'KRW=' && q.last) {
        const fx = parseFloat(String(q.last).replace(/,/g, ''));
        if (Number.isFinite(fx) && fx > 0) usdKrw = fx;
      }
    }
    if (!usdKrw) usdKrw = await fetchFallbackUsdKrw();

    const quotes = {};
    for (const q of rawList) {
      if (!q || !q.symbol || q.symbol === 'KRW=' || !q.last) continue;
      const sym = cleanCode(q.symbol);
      const pxRaw = parseFloat(String(q.last).replace(/,/g, ''));
      if (!Number.isFinite(pxRaw) || pxRaw <= 0) continue;
      const pctRaw = parseFloat(String(q.change_pct || '0').replace(/[%+,]/g, '')) || 0;
      const cur = String(q.currencyCode || 'USD').toUpperCase();
      const priceKrw = cur === 'KRW' ? Math.round(pxRaw) : (usdKrw ? Math.round(pxRaw * usdKrw) : null);
      if (!priceKrw) continue;
      quotes[sym] = {
        code: sym,
        name: q.shortName || q.name || sym,
        priceUsd: cur === 'USD' ? pxRaw : null,
        priceKrw,
        usdKrw: cur === 'USD' ? usdKrw : null,
        currency: cur,
        changePct: pctRaw,
        levHint: detectLeverageFromName(q.name || q.shortName || ''),
        at: nowHM()
      };
    }
    return { quotes, usdKrw };
  }

  /**
   * SKD 객체의 보유 종목 시세를 일괄 갱신 (종목코드가 있는 항목만 조회, 오프라인이면 기존 가격 유지)
   */
  async function refreshStockPrices(skd) {
    if (!skd || !Array.isArray(skd.accounts)) return { updated: 0, online: false };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { updated: 0, online: false };
    }

    const krCodes = [];
    const usCodes = [];
    for (const acc of skd.accounts) {
      for (const it of (acc.items || [])) {
        const c = cleanCode(it.code || '');
        if (!c) continue;
        if (isKoreanCode(c)) krCodes.push(normKoreanCode(c));
        else usCodes.push(c);
      }
    }
    if (!krCodes.length && !usCodes.length) return { updated: 0, online: true };

    const [krMap, usRes] = await Promise.all([
      fetchNaverJsonp(krCodes),
      fetchUsAndFxQuotes(usCodes)
    ]);

    let updated = 0;
    let maxAbsMove = 0;

    for (const acc of skd.accounts) {
      for (const it of (acc.items || [])) {
        const rawC = cleanCode(it.code || '');
        if (!rawC) continue;
        const q = isKoreanCode(rawC) ? krMap[normKoreanCode(rawC)] : usRes.quotes[rawC];
        if (!q || !q.priceKrw) continue;

        it.px = q.priceKrw;
        it.pxAt = q.at;
        it.chgPct = q.changePct;
        if (q.priceUsd != null) it.pxUsd = q.priceUsd;
        if (q.usdKrw != null) {
          it.fx = Math.round(q.usdKrw * 10) / 10;
          // 달러 평단가로 입력한 종목은 환율에 맞춰 원화 평단가·익절선도 함께 환산
          if (it.avgUsd && it.avgUsd > 0) {
            it.avg = Math.round(it.avgUsd * q.usdKrw);
            if (!it.customTp) it.tp = Math.round(it.avg * 1.5);
          }
        }
        if ((!it.n || it.n === rawC) && q.name) it.n = q.name;
        if ((!it.kind || it.kind === '일반') && q.levHint) {
          it.kind = q.levHint.kind;
          if (q.levHint.lev > 1) it.lev = q.levHint.lev;
        }
        if (Math.abs(q.changePct || 0) > maxAbsMove) {
          maxAbsMove = Math.abs(q.changePct || 0);
        }
        updated++;
      }
    }

    if (updated > 0) {
      skd.asof = nowYMDHM();
      skd.dayMove = Math.round(maxAbsMove * 10) / 10;
      if (usRes.usdKrw) skd.usdKrw = Math.round(usRes.usdKrw * 10) / 10;
    }
    return { updated, online: true, usdKrw: usRes.usdKrw || null };
  }

  root.HBQuotes = {
    cleanCode,
    isKoreanCode,
    normKoreanCode,
    detectLeverageFromName,
    refreshStockPrices
  };
})(typeof self !== 'undefined' ? self : this);
