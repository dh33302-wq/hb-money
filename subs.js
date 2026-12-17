// HB뱅크 구독·20일 예산 기간·AI 요금제 계획 엔진 (순수 함수, 오프라인·폰 안 전용)
// 절대 규칙: 이 파일에는 개인·예시 돈 숫자를 절대 넣지 않는다.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HBSubs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_PLAN_FILE_BYTES = 512 * 1024;    // 512 KB
  const MAX_BACKUP_FILE_BYTES = 5 * 1024 * 1024; // 5 MB
  const SUPPORTED_PLAN_VERSIONS = new Set(['1.0']);
  const VALID_OPTIONS = new Set(['A', 'B', 'C', 'D']);
  const VALID_CYCLES = new Set(['m', 'y', 'w']);
  const VALID_CATS = new Set(['work', 'personal']);

  // 일반 서비스 가맹점 사전 (서비스명·기본 분류·이모지만 포함, 금액·개인정보 없음)
  const MERCHANT_DICT = [
    { re: /CLAUDE|ANTHROPIC|클로드/i, name: 'Claude', cat: 'work', e: '🤖' },
    { re: /OPENAI|CHATGPT|챗지피티/i, name: 'ChatGPT', cat: 'work', e: '🤖' },
    { re: /GEMINI|GOOGLE\s*ONE|GOOGLE\s*AI|GOOGLE\s*CLOUD/i, name: 'Gemini / Google', cat: 'work', e: '✨' },
    { re: /PERPLEXITY|퍼플렉시티/i, name: 'Perplexity', cat: 'work', e: '🔎' },
    { re: /CURSOR/i, name: 'Cursor', cat: 'work', e: '💻' },
    { re: /GITHUB/i, name: 'GitHub', cat: 'work', e: '🐙' },
    { re: /MIDJOURNEY/i, name: 'Midjourney', cat: 'work', e: '🎨' },
    { re: /TRIPO/i, name: 'Tripo 3D', cat: 'work', e: '🧊' },
    { re: /AUTODESK|3DS\s*MAX|맥스\s*인디/i, name: 'Autodesk Max', cat: 'work', e: '🛠️' },
    { re: /ADOBE|어도비/i, name: 'Adobe', cat: 'work', e: '🅰️' },
    { re: /NOTION|노션/i, name: 'Notion', cat: 'work', e: '📝' },
    { re: /FIGMA/i, name: 'Figma', cat: 'work', e: '🎨' },
    { re: /YOUTUBE|유튜브/i, name: 'YouTube', cat: 'personal', e: '📺' },
    { re: /NETFLIX|넷플릭스/i, name: 'Netflix', cat: 'personal', e: '🎬' },
    { re: /SPOTIFY|스포티파이/i, name: 'Spotify', cat: 'personal', e: '🎵' },
    { re: /MELON|멜론|FLO|플로/i, name: '음악 스트리밍', cat: 'personal', e: '🎵' },
    { re: /APPLE\.COM|ICLOUD|애플/i, name: 'Apple / iCloud', cat: 'personal', e: '🍎' },
    { re: /배민클럽|배달의민족.*클럽/i, name: '배민클럽', cat: 'personal', e: '🛵' },
    { re: /쿠팡\s*와우|COUPANG\s*WOW/i, name: '쿠팡 와우', cat: 'personal', e: '📦' },
    { re: /네이버\s*플러스|NAVER\s*PLUS/i, name: '네이버 플러스', cat: 'personal', e: '💚' },
    { re: /DEVIANTART|^DA\*|디비안아트/i, name: 'DeviantArt', cat: 'personal', e: '🖼️' },
    { re: /PATREON|패트리온/i, name: 'Patreon', cat: 'personal', e: '🎟️' },
    { re: /헬스|피트니스|GYM|짐/i, name: '헬스장', cat: 'personal', e: '🏋️' },
    { re: /SKT|KT\s*통신|LGU\+|알뜰폰|통신요금|통신비/i, name: '통신비', cat: 'personal', e: '📱' },
    { re: /보험|화재|생명/i, name: '보험', cat: 'personal', e: '🛡️' },
    { re: /월세|관리비/i, name: '월세·관리비', cat: 'personal', e: '🏠' }
  ];

  // ── 날짜·수치 유틸 (UTC 기반으로 타임존·DST 오차 제거)
  function isPlainObject(v) {
    return Boolean(v && typeof v === 'object' && !Array.isArray(v));
  }

  function isNonNegInt(v) {
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  }

  function parseYMD(s) {
    if (typeof s !== 'string') return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) return null;
    return { y, m: mo, d };
  }

  function isValidYMD(s) {
    return parseYMD(s) !== null;
  }

  function formatYMD(y, m, d) {
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }

  function daysInMonth(y, m) {
    return new Date(Date.UTC(y, m, 0)).getUTCDate();
  }

  function toUTCms(s) {
    const p = parseYMD(s);
    if (!p) return null;
    return Date.UTC(p.y, p.m - 1, p.d);
  }

  function diffDays(a, b) {
    const ua = toUTCms(a), ub = toUTCms(b);
    if (ua === null || ub === null) return 0;
    return Math.round((ub - ua) / 86400000);
  }

  function addDays(s, n) {
    const u = toUTCms(s);
    if (u === null) return s;
    const dt = new Date(u + n * 86400000);
    return formatYMD(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }

  function addMonthsClamped(s, months, anchorDay) {
    const p = parseYMD(s);
    if (!p) return s;
    const totalM = (p.y * 12 + (p.m - 1)) + months;
    const ny = Math.floor(totalM / 12);
    const nm = (totalM % 12) + 1;
    const maxD = daysInMonth(ny, nm);
    const targetD = anchorDay ? Math.min(anchorDay, maxD) : Math.min(p.d, maxD);
    return formatYMD(ny, nm, targetD);
  }

  function addYearsClamped(s, years, anchorDay) {
    const p = parseYMD(s);
    if (!p) return s;
    const ny = p.y + years;
    const maxD = daysInMonth(ny, p.m);
    const targetD = anchorDay ? Math.min(anchorDay, maxD) : Math.min(p.d, maxD);
    return formatYMD(ny, p.m, targetD);
  }

  function roundHalfToEven(x) {
    const f = Math.floor(x);
    const frac = x - f;
    if (Math.abs(frac - 0.5) < 1e-12) {
      return (f % 2 === 0) ? f : f + 1;
    }
    return Math.round(x);
  }

  function calcProration(oldKrw, newKrw, changeDate, prevCycleDate, nextCycleDate) {
    const totalDays = diffDays(prevCycleDate, nextCycleDate);
    if (totalDays <= 0) return 0;
    const remDays = Math.max(0, diffDays(changeDate, nextCycleDate));
    const diff = newKrw - oldKrw;
    if (diff <= 0) return 0;
    return roundHalfToEven((diff * remDays) / totalDays);
  }

  function median(arr) {
    if (!arr.length) return 0;
    const s = arr.slice().sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  // ── 가맹점 정규화 & 결제 수단 마스킹 (별칭 + 끝 4자리만)
  function normalizeMerchant(raw) {
    const orig = String(raw || '').trim();
    for (const entry of MERCHANT_DICT) {
      if (entry.re.test(orig)) {
        return {
          key: entry.name.toLowerCase().replace(/\s+/g, '_'),
          name: entry.name,
          cat: entry.cat,
          e: entry.e,
          matchedDict: true
        };
      }
    }
    let clean = orig
      .replace(/^(DA\*|CBA\*|GOOGLE\s*\*|PAYPAL\s*\*|ALIPAY[\s_*]*|INI_|KCP_|NICE_|KG이니시스[\s_]*|토스페이먼츠[\s_]*)/i, '')
      .replace(/\(주\)|주식회사/g, '')
      .replace(/#\d+|\s+\d{2,}$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean) clean = orig || '미상 결제';
    const key = clean.replace(/\d+/g, '').replace(/[^a-zA-Z0-9가-힣]/g, '').toLowerCase() || clean.toLowerCase();
    return { key, name: clean, cat: 'personal', e: '🔁', matchedDict: false };
  }

  function formatPaymentMethod(rawPay) {
    const s = String(rawPay || '').trim();
    if (!s) return { alias: '결제수단 미상', last4: '', display: '결제수단 미상' };
    // 끝 4자리 숫자만 추출 (전체 카드번호·계좌번호 노출 절대 금지)
    const digitMatches = s.match(/\d{4,}/g);
    let last4 = '';
    if (digitMatches && digitMatches.length) {
      const lastSeq = digitMatches[digitMatches.length - 1];
      last4 = lastSeq.slice(-4);
    }
    let alias = s
      .replace(/\([^)]*\d+[^)]*\)/g, '')
      .replace(/[\d*\-_/]+/g, ' ')
      .replace(/[·•]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!alias) alias = last4 ? '카드' : '결제수단';
    return {
      alias,
      last4,
      display: last4 ? `${alias} · ${last4}` : alias
    };
  }

  // ── 1. 정기 결제 자동 인식 (월·연·주 결제, 환율 변동 ±22%, 중간 해지, 같은 가맹점 여러 요금제)
  function clusterByAmount(txList, tolRatio) {
    const tol = tolRatio || 0.22;
    const sorted = txList.slice().sort((a, b) => a.amt - b.amt);
    const clusters = [];
    for (const tx of sorted) {
      let placed = false;
      for (const cl of clusters) {
        const ref = cl.anchor;
        if (ref > 0 && Math.abs(tx.amt - ref) / Math.max(tx.amt, ref) <= tol) {
          cl.items.push(tx);
          cl.anchor = median(cl.items.map(x => x.amt));
          placed = true;
          break;
        }
      }
      if (!placed) {
        clusters.push({ anchor: tx.amt, items: [tx] });
      }
    }
    return clusters.map(c => c.items);
  }

  function analyzeCluster(items, today) {
    const sorted = items.slice().sort((a, b) => a.d.localeCompare(b.d));
    const uniqueByDate = [];
    for (const tx of sorted) {
      if (!uniqueByDate.length || uniqueByDate[uniqueByDate.length - 1].d !== tx.d) {
        uniqueByDate.push(tx);
      }
    }
    if (uniqueByDate.length < 2) return null;

    const gaps = [];
    for (let i = 1; i < uniqueByDate.length; i++) {
      gaps.push(diffDays(uniqueByDate[i - 1].d, uniqueByDate[i].d));
    }

    const medGap = median(gaps);
    const lastGap = gaps[gaps.length - 1];
    const amts = uniqueByDate.map(x => x.amt);
    const minAmt = Math.min(...amts);
    const maxAmt = Math.max(...amts);
    const medAmt = Math.round(median(amts));
    const spreadPct = maxAmt > 0 ? Math.round(((maxAmt - minAmt) / maxAmt) * 1000) / 10 : 0;

    let cyc = null;
    if (uniqueByDate.length >= 3) {
      const wHits = gaps.filter(g => g >= 5 && g <= 9).length;
      const mHits = gaps.filter(g => g >= 25 && g <= 36).length;
      const yHits = gaps.filter(g => g >= 350 && g <= 380).length;

      if (wHits / gaps.length >= 0.75 && medGap >= 6 && medGap <= 8 && lastGap >= 5 && lastGap <= 10) {
        cyc = 'w';
      } else if (mHits / gaps.length >= 0.75 && medGap >= 26 && medGap <= 35 && lastGap >= 25 && lastGap <= 36) {
        cyc = 'm';
      } else if (yHits / gaps.length >= 0.75 && lastGap >= 350 && lastGap <= 380) {
        cyc = 'y';
      }
    } else if (uniqueByDate.length === 2) {
      const g = gaps[0];
      if (g >= 26 && g <= 35 && spreadPct <= 22) {
        cyc = 'm';
      } else if (g >= 350 && g <= 380 && spreadPct <= 22) {
        cyc = 'y';
      }
    }

    if (!cyc) return null;

    const lastTx = uniqueByDate[uniqueByDate.length - 1];
    const lastDate = lastTx.d;
    const daysSinceLast = today ? diffDays(lastDate, today) : 0;
    const churnLimit = cyc === 'w' ? 16 : cyc === 'm' ? 45 : 400;
    const churned = Boolean(today && daysSinceLast > churnLimit);

    // 기준 결제일(anchorDay): 31일→28일→31일 같은 말일 유지
    const days = uniqueByDate.map(x => (parseYMD(x.d) || { d: 1 }).d);
    const anchorDay = Math.max(...days) >= 29 && days.some(d => d >= 28) ? Math.max(...days) : Math.round(median(days));

    let nextDate = null;
    if (cyc === 'w') {
      nextDate = addDays(lastDate, 7);
      if (!churned && today) {
        while (nextDate < today) nextDate = addDays(nextDate, 7);
      }
    } else if (cyc === 'm') {
      nextDate = addMonthsClamped(lastDate, 1, anchorDay);
      if (!churned && today) {
        let guard = 0;
        while (nextDate < today && guard++ < 24) nextDate = addMonthsClamped(nextDate, 1, anchorDay);
      }
    } else if (cyc === 'y') {
      nextDate = addYearsClamped(lastDate, 1, anchorDay);
      if (!churned && today) {
        let guard = 0;
        while (nextDate < today && guard++ < 5) nextDate = addYearsClamped(nextDate, 1, anchorDay);
      }
    }

    const payInfo = formatPaymentMethod(lastTx.pay);

    return {
      cyc,
      amt: lastTx.amt,
      medAmt,
      minAmt,
      maxAmt,
      spreadPct,
      hasFxVariance: spreadPct >= 1.5,
      count: uniqueByDate.length,
      lastDate,
      nextDate,
      anchorDay,
      churned,
      daysSinceLast,
      pay: payInfo.display,
      payAlias: payInfo.alias,
      payLast4: payInfo.last4,
      rawMerchant: lastTx.m
    };
  }

  // 같은 가맹점의 금액이 비슷한 두 요금제가 하나의 금액 클러스터에 섞였을 때 분리
  function extractPeriodicChains(items, today) {
    const sorted = items.slice().sort((a, b) => a.d.localeCompare(b.d) || a.amt - b.amt);
    const used = new Array(sorted.length).fill(false);
    const chains = [];

    for (let i = 0; i < sorted.length; i++) {
      if (used[i]) continue;
      const chainIdx = [i];
      let curIdx = i;
      while (true) {
        const cur = sorted[curIdx];
        let bestJ = -1;
        let bestScore = Infinity;
        for (let j = curIdx + 1; j < sorted.length; j++) {
          if (used[j]) continue;
          const gap = diffDays(cur.d, sorted[j].d);
          if (gap < 25 || gap > 36) continue;
          const amtDiffRatio = Math.abs(sorted[j].amt - cur.amt) / Math.max(sorted[j].amt, cur.amt, 1);
          if (amtDiffRatio > 0.22) continue;
          const dayDiff = Math.abs(gap - 30.4);
          const payBonus = formatPaymentMethod(cur.pay).display === formatPaymentMethod(sorted[j].pay).display ? 0 : 2;
          const score = amtDiffRatio * 100 + dayDiff * 0.5 + payBonus;
          if (score < bestScore) {
            bestScore = score;
            bestJ = j;
          }
        }
        if (bestJ < 0) break;
        chainIdx.push(bestJ);
        curIdx = bestJ;
      }
      if (chainIdx.length >= 2) {
        const subset = chainIdx.map(idx => sorted[idx]);
        const res = analyzeCluster(subset, today);
        if (res) {
          chainIdx.forEach(idx => { used[idx] = true; });
          chains.push(res);
        }
      }
    }
    return chains;
  }

  function analyzeClusterWithSplit(items, today) {
    // 같은 날짜에 2건 이상 반복 결제되는 경우(금액 비슷한 두 요금제가 같은 날 결제)를 먼저 확인
    const byDateCounts = {};
    for (const tx of items) byDateCounts[tx.d] = (byDateCounts[tx.d] || 0) + 1;
    const multiSameDayCount = Object.values(byDateCounts).filter(c => c >= 2).length;
    if (multiSameDayCount >= 2) {
      // 날짜별 금액 순위(낮은 금액 0번, 높은 금액 1번...)로 분리 시도
      const byDate = {};
      for (const tx of items) {
        if (!byDate[tx.d]) byDate[tx.d] = [];
        byDate[tx.d].push(tx);
      }
      const lanes = [];
      for (const list of Object.values(byDate)) {
        list.sort((a, b) => a.amt - b.amt);
        list.forEach((tx, idx) => {
          if (!lanes[idx]) lanes[idx] = [];
          lanes[idx].push(tx);
        });
      }
      const laneValid = lanes.map(l => analyzeCluster(l, today)).filter(Boolean);
      if (laneValid.length >= 2) return laneValid;
    }

    // 단일 클러스터로 정상 인식되면 그대로 반환 (환율 변동 ±22% 보존)
    const direct = analyzeCluster(items, today);
    if (direct) return [direct];

    if (items.length < 4) return [];

    // 1) 결제 수단별 분리 시도
    const byPay = {};
    for (const tx of items) {
      const pk = formatPaymentMethod(tx.pay).display;
      if (!byPay[pk]) byPay[pk] = [];
      byPay[pk].push(tx);
    }
    if (Object.keys(byPay).length > 1) {
      const payRes = [];
      for (const subItems of Object.values(byPay)) {
        const r = analyzeCluster(subItems, today);
        if (r) payRes.push(r);
        else if (subItems.length >= 4) payRes.push(...extractPeriodicChains(subItems, today));
      }
      if (payRes.length >= 2) return payRes;
    }

    // 2) 금액 허용폭을 좁혀 분리 시도 (±8%, ±4%)
    for (const tightTol of [0.08, 0.04]) {
      const subClusters = clusterByAmount(items, tightTol);
      if (subClusters.length > 1) {
        const valid = [];
        for (const sc of subClusters) {
          const r = analyzeCluster(sc, today);
          if (r) valid.push(r);
          else if (sc.length >= 4) valid.push(...extractPeriodicChains(sc, today));
        }
        if (valid.length >= 2) return valid;
      }
    }

    // 3) 결제일 주기 체인(월간 25~36일 간격) 기반 분리
    const chains = extractPeriodicChains(items, today);
    if (chains.length >= 1) return chains;

    return [];
  }

  function getServiceChanges(planSvc) {
    if (!planSvc) return [];
    const list = [];
    if (Array.isArray(planSvc.scheduled_changes)) {
      for (const ch of planSvc.scheduled_changes) {
        if (ch && ch.effective_date) list.push(ch);
      }
    }
    if (planSvc.scheduled_change && planSvc.scheduled_change.effective_date) {
      const sc = planSvc.scheduled_change;
      const dup = list.some(x =>
        x.effective_date === sc.effective_date &&
        x.new_amount_krw === sc.new_amount_krw &&
        Boolean(x.prorate) === Boolean(sc.prorate)
      );
      if (!dup) list.push(sc);
    }
    list.sort((a, b) => a.effective_date.localeCompare(b.effective_date));
    return list;
  }

  function serviceMatchesSub(svc, sub) {
    if (!svc || !sub) return false;
    const hay = (String(sub.name || '') + ' ' + String(sub.rawMerchant || '')).toUpperCase();
    if (svc.id && sub.merchantKey && sub.merchantKey.includes(String(svc.id).toLowerCase())) return true;
    if (svc.name && hay.includes(String(svc.name).toUpperCase())) return true;
    if (Array.isArray(svc.match_keywords) && svc.match_keywords.some(kw => kw && hay.includes(String(kw).toUpperCase()))) {
      return true;
    }
    return false;
  }

  // 1:1 최적 매칭 — 하나의 계획 서비스(svc.id)가 같은 가맹점의 두 요금제에 중복 적용되지 않게 보장
  function assignPlanServices(detected, plan, meta) {
    if (!plan || !Array.isArray(plan.services) || !detected.length) return;
    const pairs = [];
    for (let si = 0; si < plan.services.length; si++) {
      const svc = plan.services[si];
      if (!svc || typeof svc !== 'object') continue;
      const targetAmt = typeof svc.match_amount_krw === 'number'
        ? svc.match_amount_krw
        : (typeof svc.current_amount_krw === 'number' ? svc.current_amount_krw : null);
      for (let di = 0; di < detected.length; di++) {
        const sub = detected[di];
        if (!serviceMatchesSub(svc, sub)) continue;
        let score = 0;
        if (targetAmt !== null && targetAmt > 0 && sub.medAmt > 0) {
          score += (Math.abs(sub.medAmt - targetAmt) / Math.max(sub.medAmt, targetAmt)) * 1000;
        }
        if (typeof svc.billing_day === 'number' && sub.anchorDay) {
          const dayDiff = Math.min(
            Math.abs(sub.anchorDay - svc.billing_day),
            31 - Math.abs(sub.anchorDay - svc.billing_day)
          );
          score += dayDiff * 10;
        }
        if (svc.cycle && sub.cyc && svc.cycle !== sub.cyc) score += 500;
        if (sub.state === 'ended' || sub.state === 'hidden') score += 300;
        pairs.push({ si, di, score });
      }
    }
    pairs.sort((a, b) => a.score - b.score || a.si - b.si || a.di - b.di);
    const usedSvc = new Set();
    const usedSub = new Set();
    for (const p of pairs) {
      if (usedSvc.has(p.si) || usedSub.has(p.di)) continue;
      usedSvc.add(p.si);
      usedSub.add(p.di);
      const svc = plan.services[p.si];
      const sub = detected[p.di];
      const userMeta = (meta && meta[sub.id]) || {};
      sub.planSvc = svc;
      if (svc.prepaid_until && !sub.prepaidUntil) sub.prepaidUntil = svc.prepaid_until;
      if (isValidYMD(svc.renew_date)) sub.renewDate = svc.renew_date;
      if (!userMeta.cat && svc.category) sub.cat = svc.category;
    }
  }

  function resolvePlanNextDate(svc, today) {
    const cyc = svc.cycle || 'm';
    if (cyc === 'y') {
      // 연간 항목은 renew_date 기준으로만 고정 (월 결제일 billing_day 및 선불 종료일 prepaid_until만으로 출금일 생성 금지 — PC calc_schedule.py와 동일)
      if (isValidYMD(svc.renew_date)) {
        return svc.renew_date;
      }
      return null;
    }

    if (today && svc.billing_day) {
      const p = parseYMD(today);
      const maxD = daysInMonth(p.y, p.m);
      let cand = formatYMD(p.y, p.m, Math.min(svc.billing_day, maxD));
      if (cand < today) cand = addMonthsClamped(cand, 1, svc.billing_day);
      if (isValidYMD(svc.prepaid_until) && cand < svc.prepaid_until) {
        let guard = 0;
        while (cand < svc.prepaid_until && guard++ < 24) {
          cand = addMonthsClamped(cand, 1, svc.billing_day);
        }
      }
      return cand;
    }
    const changes = getServiceChanges(svc);
    if (changes.length) return changes[0].effective_date;
    return null;
  }

  function detectRecurring(txs, opts) {
    const o = opts || {};
    const today = o.today || '';
    const meta = o.meta || {};
    const plan = o.plan || null;

    const byMerchant = {};
    for (const t of (txs || [])) {
      if (!t || !t.d || !t.amt || t.amt <= 0) continue;
      const norm = normalizeMerchant(t.m);
      if (!byMerchant[norm.key]) byMerchant[norm.key] = { norm, items: [] };
      byMerchant[norm.key].items.push(t);
    }

    const detected = [];
    for (const [mKey, grp] of Object.entries(byMerchant)) {
      const clusters = clusterByAmount(grp.items, 0.22);
      const valid = [];
      for (const cl of clusters) {
        valid.push(...analyzeClusterWithSplit(cl, today));
      }
      valid.sort((a, b) => a.medAmt - b.medAmt || a.anchorDay - b.anchorDay);
      const roundedK = valid.map(v => Math.round(v.medAmt / 1000));
      const hasDupK = new Set(roundedK).size < roundedK.length;

      valid.forEach((v, idx) => {
        const multiTier = valid.length > 1;
        const id = multiTier ? `${mKey}#${idx + 1}` : mKey;
        const tierLabel = multiTier
          ? (hasDupK
            ? ` (${Math.round(v.medAmt / 1000).toLocaleString('ko-KR')}천원대 · ${v.anchorDay}일)`
            : ` (${Math.round(v.medAmt / 1000).toLocaleString('ko-KR')}천원대)`)
          : '';
        const name = grp.norm.name + tierLabel;
        const userMeta = meta[id] || {};
        const state = userMeta.state || (v.churned ? 'ended' : 'auto'); // 'confirmed' | 'hidden' | 'auto' | 'ended'
        const cat = userMeta.cat || grp.norm.cat; // 'work' | 'personal'
        detected.push({
          id,
          merchantKey: mKey,
          name,
          e: grp.norm.e,
          ...v,
          cat,
          state,
          source: 'banksalad',
          planSvc: null,
          prepaidUntil: null,
          renewDate: v.cyc === 'y' ? v.nextDate : null
        });
      });
    }

    // 1:1 최적 매칭으로 계획 서비스를 감지된 구독에 연결
    assignPlanServices(detected, plan, meta);

    // AI 계획에만 있고 뱅샐 내역에는 아직 없는 서비스도 표시
    if (plan && Array.isArray(plan.services)) {
      for (const svc of plan.services) {
        if (!svc || typeof svc !== 'object') continue;
        const already = detected.some(d => d.planSvc && d.planSvc.id === svc.id);
        if (already) continue;
        const id = 'plan:' + svc.id;
        const userMeta = meta[id] || {};
        const nextDate = resolvePlanNextDate(svc, today);
        const payInfo = formatPaymentMethod(svc.payment_alias || '계획 등록');
        const anchorDay = (svc.cycle === 'y' && isValidYMD(svc.renew_date))
          ? parseYMD(svc.renew_date).d
          : (svc.billing_day || (nextDate ? (parseYMD(nextDate) || { d: 20 }).d : 20));
        detected.push({
          id,
          merchantKey: svc.id,
          name: svc.name,
          e: svc.category === 'work' ? '🤖' : '🔁',
          cyc: svc.cycle || 'm',
          amt: Number(svc.current_amount_krw) || 0,
          medAmt: Number(svc.current_amount_krw) || 0,
          minAmt: Number(svc.current_amount_krw) || 0,
          maxAmt: Number(svc.current_amount_krw) || 0,
          spreadPct: 0,
          hasFxVariance: false,
          count: 0,
          lastDate: null,
          nextDate,
          anchorDay,
          churned: false,
          daysSinceLast: 0,
          pay: payInfo.display,
          payAlias: payInfo.alias,
          payLast4: payInfo.last4,
          rawMerchant: svc.plan || svc.name,
          cat: userMeta.cat || svc.category || 'work',
          state: userMeta.state || 'confirmed',
          source: 'plan',
          planSvc: svc,
          prepaidUntil: svc.prepaid_until || null,
          renewDate: svc.renew_date || (svc.cycle === 'y' ? nextDate : null)
        });
      }
    }

    // 정렬: 활성(confirmed/auto) 먼저 → nextDate 오름차순 → 중단/숨김 뒤로
    const rank = s => (s === 'confirmed' ? 0 : s === 'auto' ? 1 : s === 'ended' ? 2 : 3);
    detected.sort((a, b) => rank(a.state) - rank(b.state) || (a.nextDate || '9999').localeCompare(b.nextDate || '9999') || b.amt - a.amt);
    return detected;
  }

  // ── 2. 20일 예산 기간 (20일 ~ 다음 달 19일)
  function budgetPeriod20(dateStr) {
    const p = parseYMD(dateStr);
    if (!p) return null;
    let sy, sm, ey, em;
    if (p.d >= 20) {
      sy = p.y; sm = p.m;
      ey = p.m === 12 ? p.y + 1 : p.y;
      em = p.m === 12 ? 1 : p.m + 1;
    } else {
      sy = p.m === 1 ? p.y - 1 : p.y;
      sm = p.m === 1 ? 12 : p.m - 1;
      ey = p.y; em = p.m;
    }
    const start = formatYMD(sy, sm, 20);
    const end = formatYMD(ey, em, 19);
    return {
      key: `${sy}-${String(sm).padStart(2, '0')}`,
      start,
      end,
      label: `${sm}/20~${em}/19`,
      shortLabel: `${sm}/20`
    };
  }

  function nextPaydayPeriod20(todayStr) {
    const p = parseYMD(todayStr);
    if (!p) return null;
    if (p.d <= 20) {
      return budgetPeriod20(formatYMD(p.y, p.m, 20));
    }
    const ny = p.m === 12 ? p.y + 1 : p.y;
    const nm = p.m === 12 ? 1 : p.m + 1;
    return budgetPeriod20(formatYMD(ny, nm, 20));
  }

  function listPeriods20(basePeriodStart, count) {
    const out = [];
    const n = Math.max(1, count || 6);
    const p = parseYMD(basePeriodStart);
    if (!p) return out;
    for (let i = 0; i < n; i++) {
      const totalM = (p.y * 12 + (p.m - 1)) + i;
      const y = Math.floor(totalM / 12);
      const m = (totalM % 12) + 1;
      out.push(budgetPeriod20(formatYMD(y, m, 20)));
    }
    return out;
  }

  function resolveEffectiveState(sub, occDate) {
    const prepaidUntil = sub.prepaidUntil || (sub.planSvc && sub.planSvc.prepaid_until) || null;
    if (prepaidUntil && occDate < prepaidUntil) {
      return { amt: 0, changeNote: '' };
    }
    let amt = Number(sub.amt) || 0;
    let changeNote = '';
    const changes = getServiceChanges(sub.planSvc);
    for (const sc of changes) {
      if (sc.effective_date && occDate >= sc.effective_date) {
        if (typeof sc.new_amount_krw === 'number') amt = sc.new_amount_krw;
        changeNote = sc.note || (sc.new_plan ? `${sc.new_plan} 변경` : '예정 변경');
      }
    }
    return { amt, changeNote };
  }

  function resolveFixedOutDate(outVal, today, period) {
    if (!outVal) return null;
    if (outVal === true) return isValidYMD(today) ? today : (period ? period.start : null);
    if (typeof outVal !== 'string') return null;
    const s = outVal.trim();
    if (isValidYMD(s)) return s;
    const m = /^(\d{1,2})[/-](\d{1,2})$/.exec(s);
    if (!m) return null;
    const om = Number(m[1]), od = Number(m[2]);
    const ref = parseYMD(today) || (period ? parseYMD(period.start) : null);
    if (!ref) return null;
    let y = ref.y;
    if (ref.m === 1 && om === 12) y = ref.y - 1;
    else if (ref.m === 12 && om === 1) y = ref.y + 1;
    let cand = formatYMD(y, om, od);
    if (isValidYMD(cand) && isValidYMD(today) && cand > today) cand = formatYMD(y - 1, om, od); // 나간 날은 오늘보다 뒤일 수 없다
    return isValidYMD(cand) ? cand : null;
  }

  // 특정 20일 기간 안에 발생하는 구독/고정지출 실제 출금 예정 계산 (기결제·선불·일할·당일 완료 반영)
  function occurrencesInPeriod(sub, period, opts) {
    if (!sub || sub.state === 'hidden' || sub.state === 'ended' || sub.churned) return [];
    const o = opts || {};
    const today = o.today || '';
    const results = [];
    const start = period.start;
    const end = period.end;
    const cyc = sub.cyc || 'm';
    const anchor = sub.anchorDay || (sub.nextDate ? (parseYMD(sub.nextDate) || { d: 20 }).d : 20);
    const prepaidUntil = sub.prepaidUntil || (sub.planSvc && sub.planSvc.prepaid_until) || null;
    const changes = getServiceChanges(sub.planSvc);
    const fixedPaidDate = sub.source === 'fixed' ? resolveFixedOutDate(sub.out, today, period) : null;
    const fixedPaidPeriod = fixedPaidDate ? budgetPeriod20(fixedPaidDate) : null;

    const isAlreadyPaid = occDate => {
      if (today && occDate < today) return true;
      if (sub.source === 'banksalad' && sub.lastDate && occDate <= sub.lastDate) return true;
      if (sub.source === 'fixed' && fixedPaidDate) {
        if (occDate <= fixedPaidDate) return true;
        const occP = budgetPeriod20(occDate);
        if (fixedPaidPeriod && occP && occP.key === fixedPaidPeriod.key) return true;
      }
      return false;
    };

    if (cyc === 'm') {
      const ps = parseYMD(start), pe = parseYMD(end);
      const cands = [
        formatYMD(ps.y, ps.m, Math.min(anchor, daysInMonth(ps.y, ps.m))),
        formatYMD(pe.y, pe.m, Math.min(anchor, daysInMonth(pe.y, pe.m)))
      ];
      const seen = new Set();
      for (const c of cands) {
        if (c >= start && c <= end && !seen.has(c)) {
          seen.add(c);
          if (isAlreadyPaid(c)) continue;
          if (prepaidUntil && c < prepaidUntil) continue;
          const { amt, changeNote } = resolveEffectiveState(sub, c);
          if (amt > 0) results.push({ date: c, amt, changeNote });
        }
      }

      // 중도 상향 일할 차액 (calc_schedule.py와 동일 규칙)
      for (const ch of changes) {
        if (!ch.prorate || !isValidYMD(ch.effective_date)) continue;
        const chDate = ch.effective_date;
        if (chDate < start || chDate > end) continue;
        if (isAlreadyPaid(chDate)) continue;
        const pc = parseYMD(chDate);
        const curMonthBd = formatYMD(pc.y, pc.m, Math.min(anchor, daysInMonth(pc.y, pc.m)));
        let prevBd, nextBd;
        if (chDate === curMonthBd) continue;
        if (chDate > curMonthBd) {
          prevBd = curMonthBd;
          nextBd = addMonthsClamped(curMonthBd, 1, anchor);
        } else {
          prevBd = addMonthsClamped(curMonthBd, -1, anchor);
          nextBd = curMonthBd;
        }
        const prevDay = addDays(chDate, -1);
        const oldAmt = resolveEffectiveState({ ...sub, prepaidUntil: null }, prevDay).amt;
        const newAmt = typeof ch.new_amount_krw === 'number' ? ch.new_amount_krw : oldAmt;
        const prorated = calcProration(oldAmt, newAmt, chDate, prevBd, nextBd);
        if (prorated > 0) {
          results.push({
            date: chDate,
            amt: prorated,
            changeNote: ch.note || '중도 상향 일할 차액',
            isProration: true
          });
        }
      }
    } else if (cyc === 'y') {
      // 연간 구독은 renew_date 기준으로만 계산 (월 결제일 billing_day·선불 종료일 prepaid_until만으로 출금 생성 금지, 창 밖 이듬해 갱신 추가 금지 — PC calc_schedule.py와 동일)
      const fixedRenew = (isValidYMD(sub.renewDate) ? sub.renewDate : null)
        || (sub.planSvc && isValidYMD(sub.planSvc.renew_date) ? sub.planSvc.renew_date : null);
      const targetDate = fixedRenew
        || (sub.source === 'plan' ? null : (
          (isValidYMD(sub.nextDate) ? sub.nextDate : null)
          || (isValidYMD(sub.lastDate) ? addYearsClamped(sub.lastDate, 1) : null)
        ));
      if (targetDate && targetDate >= start && targetDate <= end) {
        if (!isAlreadyPaid(targetDate) && !(prepaidUntil && targetDate < prepaidUntil)) {
          const { amt, changeNote } = resolveEffectiveState(sub, targetDate);
          if (amt > 0) results.push({ date: targetDate, amt, changeNote });
        }
      }
    } else if (cyc === 'w') {
      const ref = sub.nextDate || sub.lastDate;
      if (ref) {
        const diff = diffDays(ref, start);
        const step = Math.floor(diff / 7);
        let cur = addDays(ref, step * 7);
        while (cur < start) cur = addDays(cur, 7);
        let guard = 0;
        while (cur <= end && guard++ < 8) {
          if (!isAlreadyPaid(cur) && !(prepaidUntil && cur < prepaidUntil)) {
            const { amt, changeNote } = resolveEffectiveState(sub, cur);
            if (amt > 0) results.push({ date: cur, amt, changeNote });
          }
          cur = addDays(cur, 7);
        }
      }
    }

    return results
      .filter(r => !sub.minDate || r.date >= sub.minDate)
      .map(r => ({
        date: r.date,
        id: sub.id,
        name: sub.name,
        e: sub.e || '🔁',
        amt: r.amt,
        cyc,
        cat: sub.cat || 'personal',
        pay: sub.pay || '',
        payLast4: sub.payLast4 || '',
        changeNote: r.changeNote,
        isProration: Boolean(r.isProration),
        source: sub.source || 'banksalad'
      }));
  }

  // 기존 ACC의 고정 지출(t==='f') 중 구독 목록과 겹치지 않는 항목을 예산 기간에 합산
  function collectNonDupFixedItems(accList, subsList) {
    const subKeys = new Set((subsList || []).filter(s => s.state !== 'hidden').map(s => normalizeMerchant(s.name).key));
    const fixed = [];
    (accList || []).forEach(a => {
      (a.it || []).forEach(x => {
        if (x.t !== 'f' || !x.amt || x.amt <= 0) return;
        const norm = normalizeMerchant(x.n);
        if (subKeys.has(norm.key)) return;
        const nextParsed = x.next ? parseYMD(x.next) : null;
        fixed.push({
          id: 'fixed:' + a.n + ':' + x.n,
          name: x.n,
          e: x.e || '📌',
          amt: x.amt,
          cyc: 'm',
          anchorDay: x.day || (nextParsed ? nextParsed.d : 20),
          nextDate: x.next || null,
          minDate: x.next || null,
          out: x.out || null,
          cat: a.n === '작업 통장' ? 'work' : 'personal',
          pay: a.n,
          payLast4: '',
          state: 'confirmed',
          churned: false,
          source: 'fixed'
        });
      });
    });
    return fixed;
  }

  function buildPeriodSchedule(subsList, period, accList, opts) {
    const fixed = collectNonDupFixedItems(accList, subsList);
    const all = [...(subsList || []), ...fixed];
    const items = [];
    for (const s of all) {
      items.push(...occurrencesInPeriod(s, period, opts));
    }
    items.sort((a, b) => a.date.localeCompare(b.date) || b.amt - a.amt);
    const total = items.reduce((s, x) => s + x.amt, 0);
    const workTotal = items.filter(x => x.cat === 'work').reduce((s, x) => s + x.amt, 0);
    const personalTotal = total - workTotal;
    return {
      period,
      items,
      total,
      workTotal,
      personalTotal,
      count: items.length,
      hasYearly: items.some(x => x.cyc === 'y')
    };
  }

  function buildSixPeriodSeries(subsList, baseStartDate, accList, count, opts) {
    const periods = listPeriods20(baseStartDate, count || 6);
    let cum = 0;
    return periods.map(p => {
      const sch = buildPeriodSchedule(subsList, p, accList, opts);
      cum += sch.total;
      return {
        ...sch,
        cumulative: cum
      };
    });
  }

  // ── 3. 결제 3일 전 배지 계산 (0 <= D-day <= 3, 해지·예정액 0원·선불 기간 항목 제외)
  function getUpcomingWithinDays(subsList, today, maxDays) {
    const lim = maxDays === undefined ? 3 : maxDays;
    if (!today) return [];
    const out = [];
    for (const s of (subsList || [])) {
      if (!s || s.state === 'hidden' || s.state === 'ended' || s.churned || !s.nextDate) continue;
      const d = diffDays(today, s.nextDate);
      if (d < 0 || d > lim) continue;
      const { amt } = resolveEffectiveState(s, s.nextDate);
      if (!Number.isFinite(amt) || amt <= 0) continue;
      out.push({ ...s, amt, daysUntil: d });
    }
    out.sort((a, b) => a.daysUntil - b.daysUntil || b.amt - a.amt);
    return out;
  }

  // ── 4. HB AI 요금제 계획 (hb_subs_plan.json) & 백업·증권 중첩 필드 공통 엄격 검증
  const isFiniteNum = v => typeof v === 'number' && Number.isFinite(v);
  const isNonNegNum = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const VALID_ACC_ITEM_TYPES = new Set(['f', 'v', 'c', 'o']);
  const VALID_SUB_META_STATES = new Set(['auto', 'confirmed', 'hidden', 'ended']);

  // docs/hb_subs_plan.schema.json과 1:1 일치하는 계획 파일 JSON Schema 정의
  const PLAN_CHANGE_SCHEMA = {
    type: 'object',
    required: ['effective_date', 'note'],
    additionalProperties: false,
    properties: {
      effective_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      new_plan: { type: 'string' },
      new_amount_krw: { type: 'integer', minimum: 0 },
      prorate: { type: 'boolean' },
      note: { type: 'string' }
    }
  };

  const PLAN_SCHEMA = {
    type: 'object',
    required: ['schema_version', 'generated_at', 'currency', 'services', 'options'],
    additionalProperties: false,
    properties: {
      schema_version: { type: 'string', const: '1.0' },
      generated_at: { type: 'string' },
      currency: { type: 'string', enum: ['KRW'] },
      base_option: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
      active_option: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
      services: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'name', 'plan', 'cycle', 'current_amount_krw'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
            match_keywords: { type: 'array', items: { type: 'string' } },
            plan: { type: 'string' },
            category: { type: 'string', enum: ['work', 'personal'] },
            cycle: { type: 'string', enum: ['m', 'y', 'w'] },
            billing_day: { type: ['integer', 'null'], minimum: 1, maximum: 31 },
            billing_month: { type: ['integer', 'null'], minimum: 1, maximum: 12 },
            renew_date: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            prepaid_until: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
            match_amount_krw: { type: ['integer', 'null'], minimum: 0 },
            current_amount_krw: { type: 'integer', minimum: 0 },
            payment_alias: { type: 'string' },
            scheduled_change: {
              type: ['object', 'null'],
              required: PLAN_CHANGE_SCHEMA.required,
              additionalProperties: false,
              properties: PLAN_CHANGE_SCHEMA.properties
            },
            scheduled_changes: {
              type: ['array', 'null'],
              items: PLAN_CHANGE_SCHEMA
            }
          }
        }
      },
      options: {
        type: 'array',
        minItems: 1,
        maxItems: 4,
        items: {
          type: 'object',
          required: ['key', 'label', 'monthly_krw'],
          additionalProperties: false,
          properties: {
            key: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
            label: { type: 'string' },
            summary: { type: 'string' },
            monthly_krw: { type: 'integer', minimum: 0 },
            monthly_by_period: {
              type: 'object',
              propertyNames: { pattern: '^\\d{4}-\\d{2}$' },
              additionalProperties: { type: 'integer', minimum: 0 }
            }
          }
        }
      }
    }
  };

  function matchesJsonSchemaType(val, t) {
    if (t === 'null') return val === null;
    if (t === 'boolean') return typeof val === 'boolean';
    if (t === 'string') return typeof val === 'string';
    if (t === 'integer') return typeof val === 'number' && Number.isSafeInteger(val);
    if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
    if (t === 'array') return Array.isArray(val);
    if (t === 'object') return isPlainObject(val);
    return false;
  }

  function validateByJsonSchema(val, schema, pathLabel) {
    const lbl = pathLabel || '$';
    if (!isPlainObject(schema)) return { ok: true };
    if (schema.type !== undefined) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(t => matchesJsonSchemaType(val, t))) {
        return { ok: false, error: `${lbl}: 형식이 올바르지 않아요 (허용: ${types.join('|')})` };
      }
    }
    if (val === null) return { ok: true };
    if (Object.prototype.hasOwnProperty.call(schema, 'const') && val !== schema.const) {
      return { ok: false, error: `${lbl}: 허용값(${String(schema.const)})과 일치하지 않아요` };
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
      return { ok: false, error: `${lbl}: 허용 목록(${schema.enum.join('·')})에 없는 값이에요` };
    }
    if (typeof val === 'string') {
      if (typeof schema.minLength === 'number' && val.length < schema.minLength) {
        return { ok: false, error: `${lbl}: 최소 길이(${schema.minLength}) 이상이어야 해요` };
      }
      if (typeof schema.pattern === 'string') {
        const re = new RegExp(schema.pattern);
        if (!re.test(val)) {
          return { ok: false, error: `${lbl}: 문자열 형식이 올바르지 않아요` };
        }
        if (schema.pattern === '^\\d{4}-\\d{2}-\\d{2}$' && !isValidYMD(val)) {
          return { ok: false, error: `${lbl}: 존재하지 않는 날짜(YYYY-MM-DD)예요` };
        }
      }
    }
    if (typeof val === 'number') {
      if (typeof schema.minimum === 'number' && val < schema.minimum) {
        return { ok: false, error: `${lbl}: ${schema.minimum} 이상이어야 해요` };
      }
      if (typeof schema.maximum === 'number' && val > schema.maximum) {
        return { ok: false, error: `${lbl}: ${schema.maximum} 이하여야 해요` };
      }
    }
    if (Array.isArray(val)) {
      if (typeof schema.minItems === 'number' && val.length < schema.minItems) {
        return { ok: false, error: `${lbl}: 항목이 최소 ${schema.minItems}개 필요해요` };
      }
      if (typeof schema.maxItems === 'number' && val.length > schema.maxItems) {
        return { ok: false, error: `${lbl}: 항목은 최대 ${schema.maxItems}개까지 허용돼요` };
      }
      if (isPlainObject(schema.items)) {
        for (let i = 0; i < val.length; i++) {
          const itemRes = validateByJsonSchema(val[i], schema.items, `${lbl}[${i}]`);
          if (!itemRes.ok) return itemRes;
        }
      }
    }
    if (isPlainObject(val)) {
      const reqList = Array.isArray(schema.required) ? schema.required : [];
      for (const rk of reqList) {
        if (!Object.prototype.hasOwnProperty.call(val, rk)) {
          return { ok: false, error: `${lbl}: 필수 필드(${rk})가 누락되었어요` };
        }
      }
      const props = isPlainObject(schema.properties) ? schema.properties : {};
      const keyPattern = (isPlainObject(schema.propertyNames) && typeof schema.propertyNames.pattern === 'string')
        ? new RegExp(schema.propertyNames.pattern)
        : null;
      for (const k of Object.keys(val)) {
        if (Object.prototype.hasOwnProperty.call(props, k)) {
          const propRes = validateByJsonSchema(val[k], props[k], `${lbl}.${k}`);
          if (!propRes.ok) return propRes;
        } else if (schema.additionalProperties === false) {
          return { ok: false, error: `${lbl}: 허용되지 않는 필드(${JSON.stringify(k)})가 포함되어 있어요` };
        } else if (isPlainObject(schema.additionalProperties)) {
          if (keyPattern && !keyPattern.test(k)) {
            return { ok: false, error: `${lbl}: 허용되지 않는 키 형식(${JSON.stringify(k)})이에요` };
          }
          const addRes = validateByJsonSchema(val[k], schema.additionalProperties, `${lbl}[${JSON.stringify(k)}]`);
          if (!addRes.ok) return addRes;
        }
      }
    }
    return { ok: true };
  }

  function isValidStockCode(raw) {
    // 원문 그대로 검증(공백·구분자 제거 전): 정규화로 잘못된 문자열을 통과시키지 않음
    if (typeof raw !== 'string' || !raw) return false;
    const krMatch = /^(?:[Aa](\d{6})|([0-9A-Za-z]{6}))(?:\.(?:KS|KQ|ks|kq))?$/.exec(raw);
    if (krMatch) {
      const body = (krMatch[1] || krMatch[2]).toUpperCase();
      if (/^\d{6}$/.test(body)) return true;
      const digitCnt = (body.match(/\d/g) || []).length;
      if (/^[0-9A-Z]{6}$/.test(body) && digitCnt >= 4) return true;
    }
    if (raw.length > 10) return false;
    if (!/^[A-Za-z][A-Za-z0-9]*(?:[.-][A-Za-z0-9]+)?$/.test(raw)) return false;
    if (/\d{3,}/.test(raw)) return false;
    return true;
  }

  function validateSubsPlan(obj, customSchema) {
    const schema = isPlainObject(customSchema) ? customSchema : PLAN_SCHEMA;
    const res = validateByJsonSchema(obj, schema, 'plan');
    if (!res.ok) return res;
    if (!obj.generated_at.trim()) {
      return { ok: false, error: 'plan.generated_at: 공백이 아닌 문자열이 필요해요' };
    }
    for (let i = 0; i < obj.services.length; i++) {
      const svc = obj.services[i];
      if (!svc.id.trim()) return { ok: false, error: `plan.services[${i}].id: 공백이 아닌 문자열이 필요해요` };
      if (!svc.name.trim()) return { ok: false, error: `plan.services[${i}].name: 공백이 아닌 문자열이 필요해요` };
    }
    for (let i = 0; i < obj.options.length; i++) {
      const opt = obj.options[i];
      if (!opt.label.trim()) return { ok: false, error: `plan.options[${i}].label: 공백이 아닌 문자열이 필요해요` };
      if (opt.monthly_by_period !== undefined) {
        for (const pk of Object.keys(opt.monthly_by_period)) {
          if (!/^\d{4}-\d{2}$/.test(pk)) {
            return { ok: false, error: `plan.options[${i}].monthly_by_period[${JSON.stringify(pk)}]: YYYY-MM 형식이 필요해요` };
          }
        }
      }
    }
    return { ok: true };
  }

  function validateStockData(skd, prefix, opts) {
    const p = prefix || 'skd';
    const rejectInvalidCode = Boolean(opts && opts.rejectInvalidStockCode);
    const invalidStockCodes = [];
    if (!isPlainObject(skd)) return { ok: false, error: `${p}는 객체여야 해요` };
    if (skd.asof !== undefined && skd.asof !== null && typeof skd.asof !== 'string') {
      return { ok: false, error: `${p}.asof는 문자열 또는 null이어야 해요` };
    }
    if (skd.cap !== undefined && skd.cap !== null && (!isNonNegNum(skd.cap) || skd.cap > 100)) {
      return { ok: false, error: `${p}.cap은 0~100 숫자여야 해요` };
    }
    if (skd.sellDay !== undefined && skd.sellDay !== null && (!Number.isInteger(skd.sellDay) || skd.sellDay < 1 || skd.sellDay > 31)) {
      return { ok: false, error: `${p}.sellDay는 1~31 정수여야 해요` };
    }
    if (skd.checkDay !== undefined && skd.checkDay !== null) {
      if (!Array.isArray(skd.checkDay) || skd.checkDay.length !== 2 || !Number.isInteger(skd.checkDay[0]) || skd.checkDay[0] < 1 || skd.checkDay[0] > 12 || !Number.isInteger(skd.checkDay[1]) || skd.checkDay[1] < 1 || skd.checkDay[1] > 31) {
        return { ok: false, error: `${p}.checkDay는 [월, 일] 정수 배열이어야 해요` };
      }
    }
    for (const k of ['need', 'salary', 'dayMove', 'usdKrw']) {
      if (skd[k] !== undefined && skd[k] !== null && !isFiniteNum(skd[k])) {
        return { ok: false, error: `${p}.${k}는 유한한 숫자 또는 null이어야 해요` };
      }
    }
    for (const k of ['hold6', 'demo']) {
      if (skd[k] !== undefined && skd[k] !== null && typeof skd[k] !== 'boolean') {
        return { ok: false, error: `${p}.${k}는 불리언 또는 null이어야 해요` };
      }
    }
    if (skd.loss7 !== undefined && skd.loss7 !== null) {
      if (!isPlainObject(skd.loss7) || !isNonNegInt(skd.loss7.n) || !isFiniteNum(skd.loss7.amt)) {
        return { ok: false, error: `${p}.loss7 형식이 올바르지 않아요` };
      }
    }
    if (skd.buckets !== undefined) {
      if (!isPlainObject(skd.buckets)) return { ok: false, error: `${p}.buckets는 객체여야 해요` };
      if (skd.buckets.live !== undefined) {
        if (!isPlainObject(skd.buckets.live)) return { ok: false, error: `${p}.buckets.live는 객체여야 해요` };
        for (const bk of ['have', 'month']) {
          if (skd.buckets.live[bk] !== undefined && skd.buckets.live[bk] !== null && !isNonNegNum(skd.buckets.live[bk])) {
            return { ok: false, error: `${p}.buckets.live.${bk}는 0 이상 숫자 또는 null이어야 해요` };
          }
        }
      }
      if (skd.buckets.long !== undefined) {
        if (!isPlainObject(skd.buckets.long)) return { ok: false, error: `${p}.buckets.long은 객체여야 해요` };
        if (skd.buckets.long.have !== undefined && skd.buckets.long.have !== null && !isNonNegNum(skd.buckets.long.have)) {
          return { ok: false, error: `${p}.buckets.long.have는 0 이상 숫자 또는 null이어야 해요` };
        }
      }
    }
    if (skd.goal !== undefined) {
      if (!isPlainObject(skd.goal)) return { ok: false, error: `${p}.goal은 객체여야 해요` };
      if (skd.goal.n !== undefined && typeof skd.goal.n !== 'string') return { ok: false, error: `${p}.goal.n은 문자열이어야 해요` };
      if (skd.goal.target !== undefined && !isNonNegNum(skd.goal.target)) return { ok: false, error: `${p}.goal.target은 0 이상 숫자여야 해요` };
      if (skd.goal.now !== undefined && skd.goal.now !== null && !isFiniteNum(skd.goal.now)) return { ok: false, error: `${p}.goal.now는 숫자 또는 null이어야 해요` };
      if (skd.goal.until !== undefined && skd.goal.until !== null && typeof skd.goal.until !== 'string') return { ok: false, error: `${p}.goal.until은 문자열이어야 해요` };
    }
    if (skd.accounts !== undefined) {
      if (!Array.isArray(skd.accounts)) return { ok: false, error: `${p}.accounts는 배열이어야 해요` };
      for (let i = 0; i < skd.accounts.length; i++) {
        const a = skd.accounts[i];
        if (!isPlainObject(a) || typeof a.n !== 'string' || !Array.isArray(a.items)) {
          return { ok: false, error: `${p}.accounts[${i}] 형식이 올바르지 않아요` };
        }
        if (a.use !== undefined && typeof a.use !== 'string') {
          return { ok: false, error: `${p}.accounts[${i}].use는 문자열이어야 해요` };
        }
        for (let j = 0; j < a.items.length; j++) {
          const x = a.items[j];
          if (!isPlainObject(x) || typeof x.n !== 'string' || !isNonNegNum(x.qty) || !isNonNegNum(x.avg) || !isNonNegNum(x.px)) {
            return { ok: false, error: `${p}.accounts[${i}].items[${j}] 형식이 올바르지 않아요` };
          }
          if (x.id !== undefined && x.id !== null && typeof x.id !== 'string') {
            return { ok: false, error: `${p}.accounts[${i}].items[${j}].id는 문자열이어야 해요` };
          }
          if (x.code !== undefined && x.code !== null) {
            if (typeof x.code !== 'string') return { ok: false, error: `${p}.accounts[${i}].items[${j}].code는 문자열이어야 해요` };
            if (x.code !== '' && !isValidStockCode(x.code)) {
              if (rejectInvalidCode) {
                return { ok: false, error: `${p}.accounts[${i}].items[${j}].code 형식이 올바르지 않아요 (공백·구분자 없이 국내 6자리 숫자 또는 해외 영문 티커 1~10자)` };
              }
              invalidStockCodes.push(x.code);
            }
          }
          if (x.pxAt !== undefined && x.pxAt !== null && typeof x.pxAt !== 'string') return { ok: false, error: `${p}.accounts[${i}].items[${j}].pxAt은 문자열이어야 해요` };
          if (x.kind !== undefined && x.kind !== null && typeof x.kind !== 'string') return { ok: false, error: `${p}.accounts[${i}].items[${j}].kind는 문자열이어야 해요` };
          for (const nk of ['tp', 'avgUsd', 'pxUsd', 'fx', 'lev']) {
            if (x[nk] !== undefined && x[nk] !== null && !isNonNegNum(x[nk])) {
              return { ok: false, error: `${p}.accounts[${i}].items[${j}].${nk}는 0 이상 숫자여야 해요` };
            }
          }
        }
      }
    }
    if (skd.trades !== undefined) {
      if (!Array.isArray(skd.trades)) return { ok: false, error: `${p}.trades는 배열이어야 해요` };
      for (let i = 0; i < skd.trades.length; i++) {
        const t = skd.trades[i];
        if (!isPlainObject(t) || typeof t.d !== 'string' || typeof t.side !== 'string' || typeof t.n !== 'string' || !isNonNegNum(t.qty) || !isNonNegNum(t.px)) {
          return { ok: false, error: `${p}.trades[${i}] 형식이 올바르지 않아요` };
        }
        if (t.kind !== undefined && t.kind !== null && typeof t.kind !== 'string') {
          return { ok: false, error: `${p}.trades[${i}].kind는 문자열이어야 해요` };
        }
      }
    }
    if (skd.news !== undefined) {
      if (!Array.isArray(skd.news)) return { ok: false, error: `${p}.news는 배열이어야 해요` };
      for (let i = 0; i < skd.news.length; i++) {
        const n = skd.news[i];
        if (!isPlainObject(n) || typeof n.t !== 'string') {
          return { ok: false, error: `${p}.news[${i}] 형식이 올바르지 않아요` };
        }
        for (const sk of ['src', 'url', 'sec', 'tone']) {
          if (n[sk] !== undefined && n[sk] !== null && typeof n[sk] !== 'string') {
            return { ok: false, error: `${p}.news[${i}].${sk}는 문자열이어야 해요` };
          }
        }
      }
    }
    if (skd.alerts !== undefined) {
      if (!Array.isArray(skd.alerts)) return { ok: false, error: `${p}.alerts는 배열이어야 해요` };
      for (let i = 0; i < skd.alerts.length; i++) {
        const al = skd.alerts[i];
        if (!isPlainObject(al) || typeof al.n !== 'string' || !isFiniteNum(al.below)) {
          return { ok: false, error: `${p}.alerts[${i}] 형식이 올바르지 않아요` };
        }
      }
    }
    if (skd.rebal !== undefined && skd.rebal !== null) {
      const r = skd.rebal;
      if (!isPlainObject(r) || !Array.isArray(r.options)) {
        return { ok: false, error: `${p}.rebal 형식이 올바르지 않아요` };
      }
      for (let i = 0; i < r.options.length; i++) {
        const opt = r.options[i];
        if (!Array.isArray(opt) || opt.length < 3 || typeof opt[0] !== 'string' || typeof opt[1] !== 'string' || typeof opt[2] !== 'string') {
          return { ok: false, error: `${p}.rebal.options[${i}]는 문자열 3개 배열이어야 해요` };
        }
      }
      if (r.chosen !== undefined && r.chosen !== null) {
        if (typeof r.chosen !== 'string') return { ok: false, error: `${p}.rebal.chosen은 문자열 또는 null이어야 해요` };
        if (r.chosen && !r.options.some(o => o[0] === r.chosen)) {
          return { ok: false, error: `${p}.rebal.chosen이 options에 없어요` };
        }
      }
      if (r.steps !== undefined && r.steps !== null) {
        if (!Array.isArray(r.steps) || !r.steps.every(s => typeof s === 'string')) {
          return { ok: false, error: `${p}.rebal.steps는 문자열 배열이어야 해요` };
        }
      } else if (r.chosen) {
        return { ok: false, error: `${p}.rebal.steps 배열이 필요해요` };
      }
      if (r.step !== undefined && r.step !== null && !isNonNegInt(r.step)) {
        return { ok: false, error: `${p}.rebal.step은 0 이상 정수여야 해요` };
      }
      if (r.next !== undefined && r.next !== null && typeof r.next !== 'string') {
        return { ok: false, error: `${p}.rebal.next는 문자열 또는 null이어야 해요` };
      }
    }
    return { ok: true, invalidStockCodes };
  }

  function validateBackupPayload(obj, opts) {
    if (!isPlainObject(obj)) return { ok: false, error: '백업 JSON 객체가 아니에요' };
    if (obj.v !== undefined && obj.v !== 1) {
      return { ok: false, error: `지원하지 않는 백업 버전이에요 (v=${obj.v})` };
    }
    if (obj.savedAt !== undefined && typeof obj.savedAt !== 'string') {
      return { ok: false, error: '백업 savedAt은 문자열이어야 해요' };
    }
    if (!Array.isArray(obj.acc) || obj.acc.length !== 7) {
      return { ok: false, error: '백업 통장(acc) 7개가 필요해요' };
    }
    for (let i = 0; i < obj.acc.length; i++) {
      const a = obj.acc[i];
      if (!isPlainObject(a) || typeof a.n !== 'string' || !a.n.trim() || !Array.isArray(a.it)) {
        return { ok: false, error: `acc[${i}] 형식이 올바르지 않아요` };
      }
      if (a.bal !== undefined && !isFiniteNum(a.bal)) {
        return { ok: false, error: `acc[${i}].bal은 유한한 숫자여야 해요` };
      }
      if (a.filled !== undefined && !isNonNegNum(a.filled)) {
        return { ok: false, error: `acc[${i}].filled는 0 이상 유한한 숫자여야 해요` };
      }
      if (a.fixedNote !== undefined && typeof a.fixedNote !== 'boolean' && a.fixedNote !== 0 && a.fixedNote !== 1) {
        return { ok: false, error: `acc[${i}].fixedNote 형식이 올바르지 않아요` };
      }
      for (let j = 0; j < a.it.length; j++) {
        const x = a.it[j];
        const ilbl = `acc[${i}].it[${j}]`;
        if (!isPlainObject(x) || !VALID_ACC_ITEM_TYPES.has(x.t) || typeof x.n !== 'string') {
          return { ok: false, error: `${ilbl} 형식이 올바르지 않아요` };
        }
        if (x.e !== undefined && typeof x.e !== 'string') return { ok: false, error: `${ilbl}.e는 문자열이어야 해요` };
        if (x.u !== undefined && typeof x.u !== 'string') return { ok: false, error: `${ilbl}.u는 문자열이어야 해요` };
        for (const nk of ['amt', 'spent', 'unit', 'max', 'used', 'deliv']) {
          if (x[nk] !== undefined && !isNonNegNum(x[nk])) {
            return { ok: false, error: `${ilbl}.${nk}는 0 이상 숫자여야 해요` };
          }
        }
        if (x.day !== undefined && x.day !== null && (!Number.isInteger(x.day) || x.day < 1 || x.day > 31)) {
          return { ok: false, error: `${ilbl}.day는 1~31 정수 또는 null이어야 해요` };
        }
        if (x.out !== undefined && x.out !== null && typeof x.out !== 'string') {
          return { ok: false, error: `${ilbl}.out은 문자열 또는 null이어야 해요` };
        }
        if (x.next !== undefined && x.next !== null && !isValidYMD(x.next)) {
          return { ok: false, error: `${ilbl}.next 날짜 형식이 올바르지 않아요` };
        }
        if (x.due !== undefined && x.due !== null && !isValidYMD(x.due)) {
          return { ok: false, error: `${ilbl}.due 날짜 형식이 올바르지 않아요` };
        }
      }
    }
    if (obj.per !== undefined) {
      if (!isPlainObject(obj.per) || !isValidYMD(obj.per.start) || !isValidYMD(obj.per.end)) {
        return { ok: false, error: '백업 기간(per.start/end) 날짜 형식이 올바르지 않아요' };
      }
    }
    if (obj.income !== undefined && !isNonNegInt(obj.income)) {
      return { ok: false, error: '백업 income은 유한한 0 이상 정수여야 해요' };
    }
    if (obj.includeClaude !== undefined && typeof obj.includeClaude !== 'boolean') {
      return { ok: false, error: '백업 includeClaude는 불리언이어야 해요' };
    }
    if (obj.goals !== undefined) {
      if (!Array.isArray(obj.goals)) return { ok: false, error: '백업 goals는 배열이어야 해요' };
      for (let i = 0; i < obj.goals.length; i++) {
        const g = obj.goals[i];
        if (!isPlainObject(g) || typeof g.n !== 'string' || !isNonNegNum(g.saved) || !isNonNegNum(g.target) || !isValidYMD(g.due)) {
          return { ok: false, error: `백업 goals[${i}] 형식이 올바르지 않아요` };
        }
      }
    }
    if (obj.spend !== undefined) {
      if (!Array.isArray(obj.spend)) return { ok: false, error: '백업 spend는 배열이어야 해요' };
      for (let i = 0; i < obj.spend.length; i++) {
        const r = obj.spend[i];
        if (!Array.isArray(r) || r.length < 5 || !isValidYMD(r[0]) || !Number.isInteger(r[1]) || r[1] < -1 || r[1] >= 7 || typeof r[2] !== 'string' || typeof r[3] !== 'string' || !isNonNegNum(r[4])) {
          return { ok: false, error: `백업 spend[${i}] 형식이 올바르지 않아요` };
        }
        if (r.length > 7 && r[7] !== undefined && r[7] !== null && typeof r[7] !== 'boolean' && typeof r[7] !== 'string' && !isPlainObject(r[7])) {
          return { ok: false, error: `백업 spend[${i}][7] 형식이 올바르지 않아요` };
        }
      }
    }
    if (obj.balManualAt !== undefined && obj.balManualAt !== null) {
      if (!isPlainObject(obj.balManualAt) || !Object.values(obj.balManualAt).every(v => typeof v === 'string')) {
        return { ok: false, error: '백업 balManualAt은 문자열 맵이어야 해요' };
      }
    }
    for (const tk of ['qtx', 'qhist']) {
      if (obj[tk] !== undefined) {
        if (!Array.isArray(obj[tk])) return { ok: false, error: `백업 ${tk}는 배열이어야 해요` };
        for (let i = 0; i < obj[tk].length; i++) {
          const tx = obj[tk][i];
          if (!isPlainObject(tx) || !isValidYMD(tx.d) || typeof tx.m !== 'string' || !isNonNegNum(tx.amt)) {
            return { ok: false, error: `백업 ${tk}[${i}] 형식이 올바르지 않아요` };
          }
          if (tx.cat !== undefined && tx.cat !== null && typeof tx.cat !== 'string') return { ok: false, error: `백업 ${tk}[${i}].cat은 문자열이어야 해요` };
          if (tx.pay !== undefined && tx.pay !== null && typeof tx.pay !== 'string') return { ok: false, error: `백업 ${tk}[${i}].pay는 문자열이어야 해요` };
        }
      }
    }
    if (obj.subs !== undefined) {
      if (!Array.isArray(obj.subs)) return { ok: false, error: '백업 subs는 배열이어야 해요' };
      for (let i = 0; i < obj.subs.length; i++) {
        const sb = obj.subs[i];
        if (!isPlainObject(sb) || !Number.isInteger(sb.i) || sb.i < 0 || sb.i >= 7 || typeof sb.n !== 'string' || !isNonNegNum(sb.amt)) {
          return { ok: false, error: `백업 subs[${i}] 형식이 올바르지 않아요` };
        }
        if (sb.e !== undefined && typeof sb.e !== 'string') return { ok: false, error: `백업 subs[${i}].e는 문자열이어야 해요` };
        if (sb.cyc !== undefined && !VALID_CYCLES.has(sb.cyc)) return { ok: false, error: `백업 subs[${i}].cyc 형식이 올바르지 않아요` };
        if (sb.next !== undefined && sb.next !== null && !isValidYMD(sb.next)) return { ok: false, error: `백업 subs[${i}].next 날짜 형식이 올바르지 않아요` };
        for (const sk of ['st', 'raw', 'due', 'note']) {
          if (sb[sk] !== undefined && sb[sk] !== null && typeof sb[sk] !== 'string') return { ok: false, error: `백업 subs[${i}].${sk}는 문자열이어야 해요` };
        }
      }
    }
    if (obj.recurTx !== undefined) {
      if (!Array.isArray(obj.recurTx)) return { ok: false, error: '백업 recurTx는 배열이어야 해요' };
      for (let i = 0; i < obj.recurTx.length; i++) {
        const tx = obj.recurTx[i];
        if (!isPlainObject(tx) || !isValidYMD(tx.d) || typeof tx.m !== 'string' || !isNonNegInt(tx.amt)) {
          return { ok: false, error: `백업 recurTx[${i}] 형식이 올바르지 않아요` };
        }
        if (tx.pay !== undefined && tx.pay !== null && typeof tx.pay !== 'string') return { ok: false, error: `백업 recurTx[${i}].pay는 문자열이어야 해요` };
        if (tx.cat !== undefined && tx.cat !== null && typeof tx.cat !== 'string') return { ok: false, error: `백업 recurTx[${i}].cat은 문자열이어야 해요` };
      }
    }
    if (obj.subMeta !== undefined && obj.subMeta !== null) {
      if (!isPlainObject(obj.subMeta)) return { ok: false, error: '백업 subMeta는 객체여야 해요' };
      for (const [mk, mv] of Object.entries(obj.subMeta)) {
        if (!isPlainObject(mv)) return { ok: false, error: `백업 subMeta[${mk}]는 객체여야 해요` };
        if (mv.state !== undefined && !VALID_SUB_META_STATES.has(mv.state)) return { ok: false, error: `백업 subMeta[${mk}].state가 올바르지 않아요` };
        if (mv.cat !== undefined && !VALID_CATS.has(mv.cat)) return { ok: false, error: `백업 subMeta[${mk}].cat이 올바르지 않아요` };
      }
    }
    if (obj.subPlan !== undefined && obj.subPlan !== null) {
      const spChk = validateSubsPlan(obj.subPlan);
      if (!spChk.ok) return { ok: false, error: `백업 안 subPlan 오류: ${spChk.error}` };
    }
    if (obj.budgetPlan !== undefined && obj.budgetPlan !== null) {
      const planMod = (typeof globalThis !== 'undefined' && globalThis.HBPlan && typeof globalThis.HBPlan.validateStoredPlan === 'function')
        ? globalThis.HBPlan
        : (typeof require === 'function' ? (() => { try { return require('./plan.js'); } catch (_) { return null; } })() : null);
      if (planMod) {
        const bpChk = planMod.validateStoredPlan(obj.budgetPlan);
        if (!bpChk.ok) return bpChk;
      } else if (!isPlainObject(obj.budgetPlan) || obj.budgetPlan.v !== 1) {
        return { ok: false, error: '백업 budgetPlan 형식이 올바르지 않아요' };
      }
    }
    if (obj.set !== undefined) {
      if (!isPlainObject(obj.set)) return { ok: false, error: '백업 set은 객체여야 해요' };
      for (const [sk, sv] of Object.entries(obj.set)) {
        if (!isFiniteNum(sv)) return { ok: false, error: `백업 set.${sk}는 유한한 숫자여야 해요` };
      }
    }
    for (const dk of ['lastCapture', 'lastBanksalad']) {
      if (obj[dk] !== undefined && !isValidYMD(obj[dk])) {
        return { ok: false, error: `백업 ${dk} 날짜 형식이 올바르지 않아요` };
      }
    }
    if (obj.pm !== undefined) {
      if (!Array.isArray(obj.pm) || obj.pm.length !== 7 || !obj.pm.every(isNonNegNum)) {
        return { ok: false, error: '백업 pm은 0 이상 숫자 7개 배열이어야 해요' };
      }
    }
    if (obj.streak !== undefined && !isNonNegInt(obj.streak)) {
      return { ok: false, error: '백업 streak는 0 이상 정수여야 해요' };
    }
    if (obj.rules !== undefined) {
      if (!isPlainObject(obj.rules) || !Object.values(obj.rules).every(v => typeof v === 'string')) {
        return { ok: false, error: '백업 rules는 문자열 맵이어야 해요' };
      }
    }
    if (obj.cancel !== undefined) {
      if (!Array.isArray(obj.cancel) || !obj.cancel.every(v => typeof v === 'string')) {
        return { ok: false, error: '백업 cancel은 문자열 배열이어야 해요' };
      }
    }
    if (obj.use !== undefined) {
      if (!isPlainObject(obj.use) || !Object.values(obj.use).every(v => typeof v === 'string')) {
        return { ok: false, error: '백업 use는 문자열 맵이어야 해요' };
      }
    }
    if (obj.todos !== undefined) {
      if (!isPlainObject(obj.todos) || !Object.values(obj.todos).every(v => typeof v === 'boolean')) {
        return { ok: false, error: '백업 todos는 불리언 맵이어야 해요' };
      }
    }
    if (obj.skMood !== undefined) {
      if (!isPlainObject(obj.skMood) || !Object.values(obj.skMood).every(v => typeof v === 'string')) {
        return { ok: false, error: '백업 skMood는 문자열 맵이어야 해요' };
      }
    }
    if (obj.build !== undefined && !isNonNegInt(obj.build)) {
      return { ok: false, error: '백업 build는 0 이상 정수여야 해요' };
    }
    if (obj.userConfirmedCodes !== undefined) {
      if (!Array.isArray(obj.userConfirmedCodes) || !obj.userConfirmedCodes.every(c => typeof c === 'string' && isValidStockCode(c))) {
        return { ok: false, error: '백업 userConfirmedCodes는 유효한 종목 코드 문자열 배열이어야 해요' };
      }
    }
    if (obj.importedConfirmedCodes !== undefined) {
      if (!Array.isArray(obj.importedConfirmedCodes) || !obj.importedConfirmedCodes.every(c => typeof c === 'string' && isValidStockCode(c))) {
        return { ok: false, error: '백업 importedConfirmedCodes는 유효한 종목 코드 문자열 배열이어야 해요' };
      }
    }
    if (obj.pending_unconfirm !== undefined) {
      if (!Array.isArray(obj.pending_unconfirm) || !obj.pending_unconfirm.every(c => typeof c === 'string' && isValidStockCode(c))) {
        return { ok: false, error: '백업 pending_unconfirm은 유효한 종목 코드 문자열 배열이어야 해요' };
      }
    }
    if (obj.legacyCodeNoticeShown !== undefined && typeof obj.legacyCodeNoticeShown !== 'boolean') {
      return { ok: false, error: '백업 legacyCodeNoticeShown은 불리언이어야 해요' };
    }
    let invalidStockCodes = [];
    if (obj.skd !== undefined) {
      const skChk = validateStockData(obj.skd, '백업 skd', opts);
      if (!skChk.ok) return skChk;
      if (Array.isArray(skChk.invalidStockCodes)) invalidStockCodes = skChk.invalidStockCodes;
    }
    return { ok: true, invalidStockCodes };
  }

  return {
    MAX_PLAN_FILE_BYTES,
    MAX_BACKUP_FILE_BYTES,
    MERCHANT_DICT,
    parseYMD,
    isValidYMD,
    isNonNegInt,
    formatYMD,
    daysInMonth,
    diffDays,
    addDays,
    addMonthsClamped,
    addYearsClamped,
    calcProration,
    normalizeMerchant,
    formatPaymentMethod,
    detectRecurring,
    budgetPeriod20,
    nextPaydayPeriod20,
    listPeriods20,
    resolveEffectiveState,
    occurrencesInPeriod,
    buildPeriodSchedule,
    buildSixPeriodSeries,
    getUpcomingWithinDays,
    PLAN_SCHEMA,
    validateByJsonSchema,
    validateSubsPlan,
    validateStockData,
    validateBackupPayload,
    isValidStockCode
  };
});
