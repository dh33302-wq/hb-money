// HB 은행앱 무료 지연 시세 조회기 (로컬 종목 목록 또는 사용자가 직접 확인한 종목 코드만 GET 조회 · 수량·평단가·돈 숫자는 절대 외부 전송 안 함)
// - 외부 스크립트(JSONP) 실행 경로 없음: fetch로 JSON 데이터만 수신, 실패 시 기존 가격/수동 입력 유지
// - 숫자형 입력 및 확인되지 않은 코드(예: 6자리 금액 731246)는 시세 조회에서 전면 차단
// - 한국 종목(확인된 KRX 코드): 네이버 금융 실시간 JSON fetch (CORS/네트워크 차단 시 안전 폴백)
// - 미국/해외 종목(확인된 영문 티커) + 원/달러 환율(KRW=): CNBC 공개 지연 시세 JSON + ER-API 환율 백업
(function (root) {
  'use strict';

  // 시세 응답이 갱신할 수 있는 유일한 필드 목록 (평단가·수량·종목명·구분·익절선·메모 등 사용자 입력 칸은 절대 변경하지 않음)
  const QUOTE_ITEM_FIELDS = Object.freeze(['px', 'pxAt', 'chgPct', 'pxUsd', 'fx']);
  const QUOTE_SKD_FIELDS = Object.freeze(['asof', 'dayMove', 'usdKrw']);

  function syncUsdItemKrwFromFx(targetItem, fxRate, prevFx) {
    if (!targetItem || typeof targetItem !== 'object') return false;
    const avgUsd = Number(targetItem.avgUsd);
    const fx = Number(fxRate);
    if (!Number.isFinite(avgUsd) || avgUsd <= 0 || !Number.isFinite(fx) || fx <= 1) return false;
    const hadValidFx = Number.isFinite(prevFx) && prevFx > 1;
    const looksUnconverted = !hadValidFx || targetItem.avg === Math.round(avgUsd);
    if (!looksUnconverted) return false;
    const prevAvg = Number(targetItem.avg) || 0;
    const nextAvg = Math.round(avgUsd * fx);
    targetItem.avg = nextAvg;
    if (!targetItem.tp || targetItem.tp === Math.round(prevAvg * 1.5)) {
      targetItem.tp = Math.round(nextAvg * 1.5);
    }
    return true;
  }

  function applyQuoteFieldsToItem(targetItem, patch) {
    if (!targetItem || !patch || typeof targetItem !== 'object' || typeof patch !== 'object') return false;
    const prevFx = Number(targetItem.fx);
    let changed = false;
    for (const key of QUOTE_ITEM_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined) {
        targetItem[key] = patch[key];
        changed = true;
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'fx') && Number(patch.fx) > 1) {
      syncUsdItemKrwFromFx(targetItem, patch.fx, prevFx);
    }
    return changed;
  }

  function applyQuoteFieldsToSKD(target, draft, quotePatches) {
    if (!target || typeof target !== 'object') return 0;
    let applied = 0;
    const patchMap = (quotePatches && typeof quotePatches === 'object') ? quotePatches : null;
    if (Array.isArray(target.accounts)) {
      if (patchMap) {
        for (const acc of target.accounts) {
          for (const ti of (acc && Array.isArray(acc.items) ? acc.items : [])) {
            if (!ti || typeof ti.code !== 'string') continue;
            const norm = normalizeConfirmedCode(ti.code);
            const patch = (norm && Object.prototype.hasOwnProperty.call(patchMap, norm))
              ? patchMap[norm]
              : (Object.prototype.hasOwnProperty.call(patchMap, ti.code) ? patchMap[ti.code] : null);
            if (patch && applyQuoteFieldsToItem(ti, patch)) applied++;
          }
        }
      } else if (draft && Array.isArray(draft.accounts)) {
        for (let ai = 0; ai < target.accounts.length && ai < draft.accounts.length; ai++) {
          const tItems = target.accounts[ai] && Array.isArray(target.accounts[ai].items) ? target.accounts[ai].items : [];
          const dItems = draft.accounts[ai] && Array.isArray(draft.accounts[ai].items) ? draft.accounts[ai].items : [];
          for (let ii = 0; ii < tItems.length && ii < dItems.length; ii++) {
            const ti = tItems[ii], di = dItems[ii];
            if (!ti || !di || ti.code !== di.code) continue;
            if (applyQuoteFieldsToItem(ti, di)) applied++;
          }
        }
      }
    }
    const skdSrc = (draft && typeof draft === 'object') ? draft : null;
    if (skdSrc) {
      for (const key of QUOTE_SKD_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(skdSrc, key) && skdSrc[key] !== undefined) {
          target[key] = skdSrc[key];
        }
      }
    }
    const skdFx = Number(target.usdKrw);
    if (Number.isFinite(skdFx) && skdFx > 1 && Array.isArray(target.accounts)) {
      for (const acc of target.accounts) {
        for (const ti of (acc && Array.isArray(acc.items) ? acc.items : [])) {
          if (!ti || typeof ti !== 'object') continue;
          const prevFx = Number(ti.fx);
          if (Number(ti.avgUsd) > 0 && (!(prevFx > 1) || ti.avg === Math.round(Number(ti.avgUsd)))) {
            if (!(prevFx > 1)) ti.fx = skdFx;
            syncUsdItemKrwFromFx(ti, ti.fx || skdFx, prevFx);
          }
        }
      }
    }
    return applied;
  }

  // 로컬 국내 종목 코드표 (KOSPI·KOSDAQ 대표주 및 주요 ETF)
  const KNOWN_KR_STOCKS = Object.freeze({
    '005930': '삼성전자',
    '005935': '삼성전자우',
    '000660': 'SK하이닉스',
    '373220': 'LG에너지솔루션',
    '207940': '삼성바이오로직스',
    '005380': '현대차',
    '005385': '현대차우',
    '000270': '기아',
    '068270': '셀트리온',
    '105560': 'KB금융',
    '055550': '신한지주',
    '035420': 'NAVER',
    '035720': '카카오',
    '005490': 'POSCO홀딩스',
    '051910': 'LG화학',
    '006400': '삼성SDI',
    '028260': '삼성물산',
    '012330': '현대모비스',
    '066570': 'LG전자',
    '032830': '삼성생명',
    '086790': '하나금융지주',
    '003550': 'LG',
    '033780': 'KT&G',
    '017670': 'SK텔레콤',
    '030200': 'KT',
    '032640': 'LG유플러스',
    '015760': '한국전력',
    '010130': '고려아연',
    '009150': '삼성전기',
    '011200': 'HMM',
    '034730': 'SK',
    '018260': '삼성에스디에스',
    '034020': '두산에너빌리티',
    '012450': '한화에어로스페이스',
    '042660': '한화오션',
    '329180': 'HD현대중공업',
    '009540': 'HD한국조선해양',
    '267260': 'HD현대일렉트릭',
    '000810': '삼성화재',
    '316140': '우리금융지주',
    '024110': '기업은행',
    '138040': '메리츠금융지주',
    '086520': '에코프로',
    '247540': '에코프로비엠',
    '196170': '알테오젠',
    '028300': 'HLB',
    '259960': '크래프톤',
    '352820': '하이브',
    '036570': '엔씨소프트',
    '251270': '넷마블',
    '293490': '카카오게임즈',
    '323410': '카카오뱅크',
    '377300': '카카오페이',
    '003670': '포스코퓨처엠',
    '000100': '유한양행',
    '003490': '대한항공',
    '096770': 'SK이노베이션',
    '010950': 'S-Oil',
    '005830': 'DB손해보험',
    '006800': '미래에셋증권',
    '071050': '한국금융지주',
    '005940': 'NH투자증권',
    '039490': '키움증권',
    '016360': '삼성증권',
    '000150': '두산',
    '047050': '포스코인터내셔널',
    '010140': '삼성중공업',
    '042700': '한미반도체',
    '402340': 'SK스퀘어',
    '272210': '한화시스템',
    '000720': '현대건설',
    '090430': '아모레퍼시픽',
    '051900': 'LG생활건강',
    '097950': 'CJ제일제당',
    '271560': '오리온',
    '004370': '농심',
    // 국내 주요 ETF
    '069500': 'KODEX 200',
    '102110': 'TIGER 200',
    '122630': 'KODEX 레버리지',
    '114800': 'KODEX 인버스',
    '252670': 'KODEX 200선물인버스2X',
    '233740': 'KODEX 코스닥150레버리지',
    '251340': 'KODEX 코스닥150선물인버스',
    '229200': 'KODEX 코스닥150',
    '360750': 'TIGER 미국S&P500',
    '379800': 'KODEX 미국S&P500TR',
    '360200': 'ACE 미국S&P500',
    '133690': 'TIGER 미국나스닥100',
    '379810': 'KODEX 미국나스닥100TR',
    '367380': 'ACE 미국나스닥100',
    '381170': 'TIGER 미국테크TOP10 INDXX',
    '381180': 'TIGER 미국필라델피아반도체나스닥',
    '458730': 'TIGER 미국배당다우존스',
    '446720': 'SOL 미국배당다우존스',
    '402970': 'ACE 미국배당다우존스',
    '459580': 'KODEX CD금리액티브(합성)',
    '357870': 'TIGER CD금리투자KIS(합성)',
    '449170': 'TIGER KOFR금리액티브(합성)',
    '423160': 'KODEX KOFR금리액티브(합성)',
    '411060': 'ACE KRX금현물',
    '132030': 'KODEX 골드선물(H)',
    '305080': 'TIGER 미국채10년선물',
    '453850': 'ACE 미국30년국채액티브(H)',
    '091160': 'KODEX 반도체',
    '091170': 'KODEX 은행',
    '305720': 'KODEX 2차전지산업',
    '364980': 'TIGER 2차전지테마',
    '441640': 'KODEX 미국배당커버드콜액티브',
    '476800': 'KODEX 한국부동산리츠인프라'
  });

  // 로컬 미국/해외 종목 코드표 (대표주 및 주요 ETF)
  const KNOWN_US_STOCKS = Object.freeze({
    'AAPL': 'Apple',
    'MSFT': 'Microsoft',
    'NVDA': 'NVIDIA',
    'TSLA': 'Tesla',
    'AMZN': 'Amazon',
    'GOOGL': 'Alphabet A',
    'GOOG': 'Alphabet C',
    'META': 'Meta Platforms',
    'AVGO': 'Broadcom',
    'TSM': 'TSMC',
    'AMD': 'AMD',
    'NFLX': 'Netflix',
    'BRK.B': 'Berkshire Hathaway B',
    'JPM': 'JPMorgan Chase',
    'V': 'Visa',
    'MA': 'Mastercard',
    'COST': 'Costco',
    'WMT': 'Walmart',
    'PLTR': 'Palantir',
    'COIN': 'Coinbase',
    'MSTR': 'MicroStrategy',
    'IONQ': 'IonQ',
    'ORCL': 'Oracle',
    'INTC': 'Intel',
    'QCOM': 'Qualcomm',
    'MU': 'Micron',
    'ARM': 'Arm Holdings',
    'ASML': 'ASML',
    'LLY': 'Eli Lilly',
    'UNH': 'UnitedHealth',
    'KO': 'Coca-Cola',
    'PEP': 'PepsiCo',
    'MCD': 'McDonalds',
    'DIS': 'Disney',
    'SBUX': 'Starbucks',
    'NKE': 'Nike',
    'BA': 'Boeing',
    'SPY': 'SPDR S&P 500 ETF',
    'VOO': 'Vanguard S&P 500 ETF',
    'IVV': 'iShares Core S&P 500 ETF',
    'QQQ': 'Invesco QQQ Trust',
    'QQQM': 'Invesco NASDAQ 100 ETF',
    'SCHD': 'Schwab US Dividend Equity ETF',
    'VTI': 'Vanguard Total Stock Market ETF',
    'VT': 'Vanguard Total World Stock ETF',
    'DIA': 'SPDR Dow Jones ETF',
    'IWM': 'iShares Russell 2000 ETF',
    'TQQQ': 'ProShares UltraPro QQQ 3X',
    'SQQQ': 'ProShares UltraPro Short QQQ 3X',
    'SOXL': 'Direxion Semiconductor Bull 3X',
    'SOXS': 'Direxion Semiconductor Bear 3X',
    'QLD': 'ProShares Ultra QQQ 2X',
    'SSO': 'ProShares Ultra S&P500 2X',
    'UPRO': 'ProShares UltraPro S&P500 3X',
    'JEPI': 'JPMorgan Equity Premium Income',
    'JEPQ': 'JPMorgan Nasdaq Equity Premium Income',
    'TLT': 'iShares 20+ Year Treasury Bond',
    'TMF': 'Direxion Daily 20+ Year Treasury Bull 3X',
    'SHY': 'iShares 1-3 Year Treasury Bond',
    'SGOV': 'iShares 0-3 Month Treasury Bond',
    'GLD': 'SPDR Gold Shares',
    'SLV': 'iShares Silver Trust',
    'IBIT': 'iShares Bitcoin Trust',
    'FBTC': 'Fidelity Wise Origin Bitcoin',
    'XLK': 'Technology Select Sector SPDR',
    'XLF': 'Financial Select Sector SPDR',
    'XLV': 'Health Care Select Sector SPDR',
    'SMH': 'VanEck Semiconductor ETF',
    'SOXX': 'iShares Semiconductor ETF'
  });

  function isKoreanCode(raw) {
    // 원문 그대로 검증(공백·구분자 제거 전): 문자열만 허용, 숫자형 거부
    if (typeof raw !== 'string') return false;
    const m = /^(?:[Aa](\d{6})|([0-9A-Za-z]{6}))(?:\.(?:KS|KQ|ks|kq))?$/.exec(raw);
    if (!m) return false;
    const body = (m[1] || m[2]).toUpperCase();
    if (/^\d{6}$/.test(body)) return true;
    const digitCnt = (body.match(/\d/g) || []).length;
    return /^[0-9A-Z]{6}$/.test(body) && digitCnt >= 4;
  }

  function isForeignCode(raw) {
    // 원문 그대로 검증(공백·구분자 제거 전): 문자열만 허용, 영문 시작 1~10자, 숫자 3자리 이상 연속 차단
    if (typeof raw !== 'string' || !raw || raw.length > 10) return false;
    if (isKoreanCode(raw)) return false;
    if (!/^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)?$/.test(raw)) return false;
    if (/\d{3,}/.test(raw)) return false;
    return true;
  }

  function isValidStockCode(raw) {
    return isKoreanCode(raw) || isForeignCode(raw);
  }

  function cleanCode(raw) {
    // 정규화로 잘못된 문자열을 통과시키지 않음: 원문 검증 통과한 문자열만 대문자 반환
    if (typeof raw !== 'string' || !isValidStockCode(raw)) return '';
    return raw.toUpperCase();
  }

  function normKoreanCode(raw) {
    if (!isKoreanCode(raw)) return '';
    return raw.toUpperCase().replace(/\.(KS|KQ)$/, '').replace(/^A(?=\d{6}$)/, '');
  }

  function isKnownKoreanCode(raw) {
    if (typeof raw !== 'string' || !isKoreanCode(raw)) return false;
    const norm = normKoreanCode(raw);
    return Boolean(norm && Object.prototype.hasOwnProperty.call(KNOWN_KR_STOCKS, norm));
  }

  function isKnownForeignCode(raw) {
    if (typeof raw !== 'string' || !isForeignCode(raw)) return false;
    const norm = cleanCode(raw);
    return Boolean(norm && Object.prototype.hasOwnProperty.call(KNOWN_US_STOCKS, norm));
  }

  function isKnownStockCode(raw) {
    return isKnownKoreanCode(raw) || isKnownForeignCode(raw);
  }

  function normalizeConfirmedCode(raw) {
    if (typeof raw !== 'string' || !isValidStockCode(raw)) return '';
    if (isKoreanCode(raw)) return normKoreanCode(raw);
    if (isForeignCode(raw)) return cleanCode(raw);
    return '';
  }

  function normalizeConfirmedList(list) {
    const out = new Set();
    if (!list) return out;
    const iter = list instanceof Set ? list : (Array.isArray(list) ? list : []);
    for (const raw of iter) {
      const norm = normalizeConfirmedCode(raw);
      if (norm) out.add(norm);
    }
    return out;
  }

  function isUserConfirmedCode(raw, confirmedCodes) {
    if (typeof raw !== 'string' || !isValidStockCode(raw)) return false;
    const set = confirmedCodes instanceof Set ? confirmedCodes : normalizeConfirmedList(confirmedCodes);
    if (!set.size) return false;
    const norm = normalizeConfirmedCode(raw);
    return Boolean(norm && set.has(norm));
  }

  function isAllowedKoreanCode(raw, confirmedCodes) {
    if (typeof raw !== 'string' || !isKoreanCode(raw)) return false;
    return isKnownKoreanCode(raw) || isUserConfirmedCode(raw, confirmedCodes);
  }

  function isAllowedForeignCode(raw, confirmedCodes) {
    if (typeof raw !== 'string' || !isForeignCode(raw)) return false;
    return isKnownForeignCode(raw) || isUserConfirmedCode(raw, confirmedCodes);
  }

  function isAllowedStockCode(raw, confirmedCodes) {
    return isAllowedKoreanCode(raw, confirmedCodes) || isAllowedForeignCode(raw, confirmedCodes);
  }

  function canConfirmStockCode(raw, confirmedCodes) {
    return typeof raw === 'string' && isValidStockCode(raw) && !isKnownStockCode(raw) && !isUserConfirmedCode(raw, confirmedCodes);
  }

  function lookupKnownStock(raw) {
    if (typeof raw !== 'string') return null;
    if (isKnownKoreanCode(raw)) {
      const code = normKoreanCode(raw);
      return { code, name: KNOWN_KR_STOCKS[code], market: 'KR' };
    }
    if (isKnownForeignCode(raw)) {
      const code = cleanCode(raw);
      return { code, name: KNOWN_US_STOCKS[code], market: 'US' };
    }
    return null;
  }

  function searchKnownStocks(query, limit) {
    const q = typeof query === 'string' ? query.trim().toUpperCase() : '';
    const max = Number.isInteger(limit) && limit > 0 ? limit : 8;
    const out = [];
    const pushIf = (code, name, market) => {
      if (out.length >= max) return;
      if (!q || code.includes(q) || name.toUpperCase().includes(q)) {
        out.push({ code, name, market });
      }
    };
    // 코드 앞자리 일치 우선
    if (q) {
      for (const [code, name] of Object.entries(KNOWN_KR_STOCKS)) {
        if (code.startsWith(q)) pushIf(code, name, 'KR');
      }
      for (const [code, name] of Object.entries(KNOWN_US_STOCKS)) {
        if (code.startsWith(q)) pushIf(code, name, 'US');
      }
    }
    const seen = new Set(out.map(x => x.code));
    for (const [code, name] of Object.entries(KNOWN_KR_STOCKS)) {
      if (!seen.has(code)) pushIf(code, name, 'KR');
    }
    for (const [code, name] of Object.entries(KNOWN_US_STOCKS)) {
      if (!seen.has(code)) pushIf(code, name, 'US');
    }
    return out;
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

  async function fetchKoreanQuotes(krCodes, confirmedCodes, signal) {
    if (signal && signal.aborted) return {};
    if (!Array.isArray(krCodes) || !krCodes.length) return {};
    const confirmedSet = normalizeConfirmedList(confirmedCodes);
    const verified = new Set();
    for (const raw of krCodes) {
      if (typeof raw !== 'string') continue;
      if (!isAllowedKoreanCode(raw, confirmedSet)) continue;
      const norm = normKoreanCode(raw);
      if (norm && (Object.prototype.hasOwnProperty.call(KNOWN_KR_STOCKS, norm) || confirmedSet.has(norm))) {
        verified.add(norm);
      }
    }
    const uniq = Array.from(verified);
    if (!uniq.length || (signal && signal.aborted)) return {};
    // 주의: 오직 로컬 종목 목록 또는 사용자가 확인한 국내 종목코드만 쿼리에 포함 (수량·금액 0건), 외부 스크립트 실행(JSONP) 금지
    const url = 'https://polling.finance.naver.com/api/realtime?query=SERVICE_ITEM:' + encodeURIComponent(uniq.join(','));
    const map = {};
    try {
      const r = await fetch(url, signal ? { referrerPolicy: 'no-referrer', signal } : { referrerPolicy: 'no-referrer' });
      if (!r.ok || (signal && signal.aborted)) return {};
      const payload = await r.json();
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
              name: String(row.nm || KNOWN_KR_STOCKS[cd] || cd),
              priceKrw: Math.round(nv),
              currency: 'KRW',
              changePct: pct,
              at: nowHM()
            };
          }
        }
      }
    } catch (_) {
      // CORS/오프라인/네트워크 오류 시 외부 코드를 실행하지 않고 빈 결과 반환(수동 입력·이전 가격 유지)
      return {};
    }
    return map;
  }

  async function fetchFallbackUsdKrw(signal) {
    if (signal && signal.aborted) return null;
    try {
      const r = await fetch('https://open.er-api.com/v6/latest/USD', signal ? { referrerPolicy: 'no-referrer', signal } : { referrerPolicy: 'no-referrer' });
      if (!r.ok || (signal && signal.aborted)) return null;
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

  async function fetchUsAndFxQuotes(usCodes, confirmedCodes, signal) {
    if (signal && signal.aborted) return { quotes: {}, usdKrw: null };
    if (!Array.isArray(usCodes) || !usCodes.length) return { quotes: {}, usdKrw: null };
    const confirmedSet = normalizeConfirmedList(confirmedCodes);
    const verified = new Set();
    for (const raw of usCodes) {
      if (typeof raw !== 'string') continue;
      if (!isAllowedForeignCode(raw, confirmedSet)) continue;
      const norm = cleanCode(raw);
      if (norm && (Object.prototype.hasOwnProperty.call(KNOWN_US_STOCKS, norm) || confirmedSet.has(norm))) {
        verified.add(norm);
      }
    }
    const uniq = Array.from(verified);
    if (!uniq.length || (signal && signal.aborted)) return { quotes: {}, usdKrw: null };
    const symbols = uniq.concat(['KRW=']).join('|');
    const url = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=' +
      encodeURIComponent(symbols) + '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json';

    let rawList = [];
    try {
      const r = await fetch(url, signal ? { referrerPolicy: 'no-referrer', signal } : { referrerPolicy: 'no-referrer' });
      if (r.ok && !(signal && signal.aborted)) {
        const j = await r.json();
        const fq = j && j.FormattedQuoteResult && j.FormattedQuoteResult.FormattedQuote;
        rawList = Array.isArray(fq) ? fq : (fq ? [fq] : []);
      }
    } catch (_) {}

    if (signal && signal.aborted) return { quotes: {}, usdKrw: null };
    let usdKrw = null;
    for (const q of rawList) {
      if (q && q.symbol === 'KRW=' && q.last) {
        const fx = parseFloat(String(q.last).replace(/,/g, ''));
        if (Number.isFinite(fx) && fx > 0) usdKrw = fx;
      }
    }
    if (!usdKrw) usdKrw = await fetchFallbackUsdKrw(signal);
    if (signal && signal.aborted) return { quotes: {}, usdKrw: null };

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
        name: q.shortName || q.name || KNOWN_US_STOCKS[sym] || sym,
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
   * SKD 객체의 보유 종목 시세를 일괄 갱신 (로컬 종목 목록 또는 사용자 확인 목록에 있는 문자열 코드만 조회, 숫자형·미확인 코드는 제외)
   * opts.onlyCodes가 주어지면 허용된 코드 중 해당 코드만 조회·갱신한다.
   */
  async function refreshStockPrices(skd, confirmedCodes, opts) {
    if (!skd || !Array.isArray(skd.accounts)) return { updated: 0, online: false, skippedCodes: [] };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { updated: 0, online: false, skippedCodes: [] };
    }

    const signal = opts && opts.signal ? opts.signal : null;
    if (signal && signal.aborted) return { updated: 0, online: true, skippedCodes: [], aborted: true };
    const confirmedSet = normalizeConfirmedList(confirmedCodes);
    const hasOnlyFilter = Boolean(opts && Array.isArray(opts.onlyCodes) && opts.onlyCodes.length > 0);
    const onlySet = hasOnlyFilter ? normalizeConfirmedList(opts.onlyCodes) : null;
    const krCodes = [];
    const usCodes = [];
    const skippedCodes = [];
    for (const acc of skd.accounts) {
      for (const it of (acc.items || [])) {
        if (!it || it.code === undefined || it.code === null || it.code === '') continue;
        // 숫자형 등 비문자열 코드는 문자열 변환 없이 즉시 거부
        if (typeof it.code !== 'string') {
          if (!hasOnlyFilter) skippedCodes.push(it.code);
          continue;
        }
        const rawC = it.code;
        if (isAllowedKoreanCode(rawC, confirmedSet)) {
          const norm = normKoreanCode(rawC);
          if (norm && (!onlySet || onlySet.has(norm))) krCodes.push(norm);
        } else if (isAllowedForeignCode(rawC, confirmedSet)) {
          const norm = cleanCode(rawC);
          if (norm && (!onlySet || onlySet.has(norm))) usCodes.push(norm);
        } else {
          if (!hasOnlyFilter) skippedCodes.push(rawC);
        }
      }
    }
    if (!krCodes.length && !usCodes.length) return { updated: 0, online: true, skippedCodes };

    const [krMap, usRes] = await Promise.all([
      krCodes.length ? fetchKoreanQuotes(krCodes, confirmedSet, signal) : Promise.resolve({}),
      usCodes.length ? fetchUsAndFxQuotes(usCodes, confirmedSet, signal) : Promise.resolve({ quotes: {}, usdKrw: null })
    ]);
    if (signal && signal.aborted) return { updated: 0, online: true, skippedCodes, aborted: true };

    let updated = 0;
    let maxAbsMove = 0;
    const quotePatches = {};

    for (const acc of skd.accounts) {
      for (const it of (acc.items || [])) {
        if (!it || typeof it.code !== 'string' || !isAllowedStockCode(it.code, confirmedSet)) continue;
        const rawC = it.code;
        const isKr = isAllowedKoreanCode(rawC, confirmedSet);
        const normC = isKr ? normKoreanCode(rawC) : cleanCode(rawC);
        if (onlySet && !onlySet.has(normC)) continue;
        const q = isKr ? krMap[normC] : usRes.quotes[normC];
        if (!q || !q.priceKrw) continue;

        const patch = {
          px: q.priceKrw,
          pxAt: q.at,
          chgPct: q.changePct
        };
        if (q.priceUsd != null) patch.pxUsd = q.priceUsd;
        if (q.usdKrw != null) patch.fx = Math.round(q.usdKrw * 10) / 10;
        applyQuoteFieldsToItem(it, patch);
        if (normC) quotePatches[normC] = patch;
        if (Math.abs(q.changePct || 0) > maxAbsMove) {
          maxAbsMove = Math.abs(q.changePct || 0);
        }
        updated++;
      }
    }

    const skdPatch = {};
    if (updated > 0) {
      skdPatch.asof = nowYMDHM();
      skdPatch.dayMove = Math.round(maxAbsMove * 10) / 10;
      if (usRes.usdKrw) skdPatch.usdKrw = Math.round(usRes.usdKrw * 10) / 10;
      for (const key of QUOTE_SKD_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(skdPatch, key)) skd[key] = skdPatch[key];
      }
    }
    return { updated, online: true, skippedCodes, usdKrw: usRes.usdKrw || null, quotePatches, skdPatch };
  }

  root.HBQuotes = {
    QUOTE_ITEM_FIELDS,
    QUOTE_SKD_FIELDS,
    KNOWN_KR_STOCKS,
    KNOWN_US_STOCKS,
    cleanCode,
    isKoreanCode,
    isForeignCode,
    isValidStockCode,
    isKnownKoreanCode,
    isKnownForeignCode,
    isKnownStockCode,
    normalizeConfirmedCode,
    normalizeConfirmedList,
    isUserConfirmedCode,
    isAllowedKoreanCode,
    isAllowedForeignCode,
    isAllowedStockCode,
    canConfirmStockCode,
    isVerifiedStockCode: isAllowedStockCode,
    lookupKnownStock,
    searchKnownStocks,
    normKoreanCode,
    detectLeverageFromName,
    syncUsdItemKrwFromFx,
    applyQuoteFieldsToItem,
    applyQuoteFieldsToSKD,
    refreshStockPrices
  };
})(typeof self !== 'undefined' ? self : this);
