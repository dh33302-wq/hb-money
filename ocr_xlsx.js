// HB뱅크 폰 안 전용 도구 모음: 로컬 내장 Tesseract 한국어 OCR + 뱅샐(.xlsx/.csv) 파서 (BUILD 36 · 저장소 로직은 storage.js로 완전 분리)
// 절대 규칙: 모든 이미지·파일·돈 숫자는 기기 안에서만 처리하며, 이 코드 파일에도 예시 돈 숫자를 두지 않는다.
(function (root) {
  'use strict';

  // ── 1. 카카오뱅크 홈 캡처 인식 규칙 (앱 폴더 안 로컬 Tesseract WASM + 한국어 데이터 사용)
  const CAPTURE_TARGETS = [
    { key: 'main', label: '꿀벌카카오뱅크', accIdx: 0, re: /꿀벌\s*카카오\s*뱅크|꿀벌\s*카카오|카카오\s*뱅크|카카오\s*메인/i },
    { key: 'safebox', label: '세이프박스', accIdx: -1, re: /세이프\s*박스|세이프/i },
    { key: 'study', label: '담배와 공부', accIdx: 1, re: /담배\s*와?\s*공부|담배.*공부/i },
    { key: 'love', label: '방귀통장', accIdx: 2, re: /방귀\s*통장|방귀/i },
    { key: 'toss', label: '토스뱅크 통장', accIdx: 3, re: /토스\s*뱅크(?:\s*통장)?|토스\s*통장|\b토스\b/i },
    { key: 'kb', label: 'KB종합통장', accIdx: 4, re: /KB\s*종합\s*통장|KB\s*종합|국민\s*은행/i },
    { key: 'out', label: '빠져나갈돈', accIdx: 5, re: /빠져\s*나갈\s*돈|빠져\s*나갈/i }
  ];

  function cleanMinus(s) {
    return String(s || '')
      .replace(/[−–—﹣－‒~∼]/g, '-')
      // OCR에서 쉼표 앞뒤 공백·마침표 오인식 보정
      .replace(/(\d)[.,]\s*(\d{3})\b/g, '$1,$2')
      .replace(/(\d)\s+(\d{3})\s*원/g, '$1,$2' + '원')
      .replace(/-\s+(\d)/g, '-$1');
  }

  function extractAmountsFromLine(line) {
    const s = cleanMinus(line);
    const out = [];
    // 1순위: '원' 단위 붙은 금액
    const reWon = /(-?\d{1,3}(?:,\d{3})+|-?\d+)\s*원/g;
    let m;
    while ((m = reWon.exec(s)) !== null) {
      const n = parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n)) out.push(n);
    }
    if (out.length) return out;
    // 2순위: 천 단위 쉼표가 있는 숫자 ('원'이 짤렸을 때)
    const reComma = /(-?\d{1,3}(?:,\d{3})+)/g;
    while ((m = reComma.exec(s)) !== null) {
      const n = parseInt(m[1].replace(/,/g, ''), 10);
      if (Number.isFinite(n)) out.push(n);
    }
    if (out.length) return out;
    // 3순위: 단독 숫자 (0원 등)
    const mZero = /(?:^|\s)(0)(?:\s|$)/.exec(s);
    if (mZero) out.push(0);
    return out;
  }

  function matchesTarget(t, line) {
    if (t.re.test(line)) return true;
    // OCR 자모/띄어쓰기 흔들림 보조 매칭 (공백 제거 후 핵심 글자 포함 검사)
    const compact = String(line || '').replace(/\s+/g, '');
    if (t.key === 'main' && (compact.includes('꿀벌') || compact.includes('카카오뱅크'))) return true;
    if (t.key === 'safebox' && compact.includes('세이프')) return true;
    if (t.key === 'study' && (compact.includes('담배와') || compact.includes('담배공부') || (compact.includes('담배') && compact.includes('공부')))) return true;
    if (t.key === 'love' && compact.includes('방귀')) return true;
    if (t.key === 'toss' && compact.includes('토스')) return true;
    if (t.key === 'kb' && (compact.toUpperCase().includes('KB') || compact.includes('종합통장'))) return true;
    if (t.key === 'out' && (compact.includes('빠져나갈') || compact.includes('빠져나'))) return true;
    return false;
  }

  function parseCaptureText(rawText, fallbackBalances) {
    const lines = cleanMinus(rawText || '')
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);

    const usedLineAmt = new Set();
    return CAPTURE_TARGETS.map(t => {
      let foundAmt = null;
      let matched = false;
      for (let i = 0; i < lines.length; i++) {
        if (!matchesTarget(t, lines[i])) continue;
        matched = true;
        const same = extractAmountsFromLine(lines[i]);
        if (same.length) {
          foundAmt = same[same.length - 1];
          usedLineAmt.add(i);
          break;
        }
        // 카카오뱅크 홈 배치: 잔액이 통장 이름 바로 윗줄 또는 아랫줄에 위치
        const candidates = [i - 1, i + 1, i - 2, i + 2];
        for (const ci of candidates) {
          if (ci < 0 || ci >= lines.length || usedLineAmt.has(ci)) continue;
          if (CAPTURE_TARGETS.some(other => other !== t && matchesTarget(other, lines[ci]))) continue;
          const amts = extractAmountsFromLine(lines[ci]);
          if (amts.length) {
            foundAmt = amts[0];
            usedLineAmt.add(ci);
            break;
          }
        }
        if (foundAmt !== null) break;
      }

      const fb = fallbackBalances && t.accIdx >= 0 ? fallbackBalances[t.accIdx] : 0;
      const val = foundAmt !== null ? foundAmt : (fb !== undefined && fb !== null ? fb : 0);
      const warn = !matched || foundAmt === null || val < 0;
      return {
        key: t.key,
        label: t.label,
        accIdx: t.accIdx,
        value: val,
        matched: matched && foundAmt !== null,
        warn
      };
    });
  }

  // 전처리: 노란 카드(#FEE300)·흰 바탕 모두 밝게 만들고 검정 글자·빨강 음수(#D93636) 모두 진하게 만드는 Green 채널 대비 보정
  async function preprocessCaptureCanvas(blob) {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      const targetW = Math.max(960, Math.min(1800, img.naturalWidth * 2));
      const scale = targetW / Math.max(1, img.naturalWidth);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * scale));
      c.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);

      const imgData = ctx.getImageData(0, 0, c.width, c.height);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const g = d[i + 1];
        // 밝은 배경(G >= 195: 흰색·연회색·카카오 노랑)은 깨끗한 흰색으로, 어두운 글자·빨간 마이너스(G < 150)는 진하게
        const v = g >= 200 ? 255 : g <= 90 ? 0 : Math.round(((g - 90) / 110) * 255);
        d[i] = v;
        d[i + 1] = v;
        d[i + 2] = v;
        d[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
      return c;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  let workerPromise = null;
  async function getLocalTesseractWorker() {
    if (!root.Tesseract || typeof root.Tesseract.createWorker !== 'function') return null;
    if (!workerPromise) {
      workerPromise = (async () => {
        const base = new URL('./vendor/ocr/', root.location.href).href;
        const w = await root.Tesseract.createWorker(['kor', 'eng'], 1, {
          workerPath: base + 'worker.min.js',
          corePath: base.replace(/\/$/, ''),
          langPath: base + 'lang',
          gzip: false,
          workerBlobURL: false,
          cacheMethod: 'none'
        });
        await w.setParameters({ tessedit_pageseg_mode: '6' });
        return w;
      })().catch(err => {
        workerPromise = null;
        throw err;
      });
    }
    return workerPromise;
  }

  async function recognizeCaptureImage(blob, fallbackBalances, onStatus) {
    const notify = msg => { if (typeof onStatus === 'function') onStatus(msg); };
    let rawText = '';
    let engine = 'manual';

    try {
      notify('폰 안 로컬 OCR 엔진(한국어) 준비 중…');
      const canvas = await preprocessCaptureCanvas(blob);

      // 1순위: 앱 폴더 안에 내장된 로컬 Tesseract WASM (외부 네트워크 요청 0, 오프라인 동작)
      const worker = await getLocalTesseractWorker();
      if (worker) {
        notify('폰 안에서 통장 이름·잔액 글자 읽는 중…');
        const ret = await worker.recognize(canvas);
        rawText = (ret && ret.data && ret.data.text) || '';
        engine = 'Tesseract 로컬 한국어 엔진';
      } else if (typeof root.TextDetector === 'function') {
        const detector = new root.TextDetector();
        const blocks = await detector.detect(canvas);
        if (blocks && blocks.length) {
          blocks.sort((a, b) => (a.boundingBox.y - b.boundingBox.y) || (a.boundingBox.x - b.boundingBox.x));
          rawText = blocks.map(b => b.rawValue).join('\n');
          engine = '기기 내장 TextDetector';
        }
      }
    } catch (_) {}

    const rows = parseCaptureText(rawText, fallbackBalances);
    return { engine, rawText, rows };
  }

  // ── 3. 폰 안 전용 뱅샐(.xlsx / .csv) 파서 (외부 전송 0, 예시 돈 숫자 0)
  function readU16(dv, o) { return dv.getUint16(o, true); }
  function readU32(dv, o) { return dv.getUint32(o, true); }

  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(u8);
    writer.close();
    const out = [];
    const reader = ds.readable.getReader();
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
      total += value.byteLength;
    }
    const merged = new Uint8Array(total);
    let pos = 0;
    for (const chunk of out) { merged.set(chunk, pos); pos += chunk.byteLength; }
    return new TextDecoder('utf-8').decode(merged);
  }

  async function unzipXmlMap(arrayBuffer) {
    const dv = new DataView(arrayBuffer);
    const u8 = new Uint8Array(arrayBuffer);
    let eocd = -1;
    const minOff = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('유효한 엑셀(.xlsx) 파일이 아니에요');
    const cdCount = readU16(dv, eocd + 10);
    let ptr = readU32(dv, eocd + 16);
    const files = {};
    const dec = new TextDecoder('utf-8');

    for (let i = 0; i < cdCount; i++) {
      if (readU32(dv, ptr) !== 0x02014b50) break;
      const method = readU16(dv, ptr + 10);
      const compSize = readU32(dv, ptr + 20);
      const nameLen = readU16(dv, ptr + 28);
      const extraLen = readU16(dv, ptr + 30);
      const commentLen = readU16(dv, ptr + 32);
      const localOff = readU32(dv, ptr + 42);
      const name = dec.decode(u8.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
      const lNameLen = readU16(dv, localOff + 26);
      const lExtraLen = readU16(dv, localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const slice = u8.subarray(dataStart, dataStart + compSize);
      if (method === 0) files[name] = dec.decode(slice);
      else if (method === 8) files[name] = await inflateRaw(slice);
    }
    return files;
  }

  function colIdxFromRef(ref) {
    const m = /^([A-Z]+)/.exec(ref || '');
    if (!m) return 0;
    let n = 0;
    for (let i = 0; i < m[1].length; i++) n = n * 26 + (m[1].charCodeAt(i) - 64);
    return n - 1;
  }

  function excelSerialToYMD(num) {
    const epochShift = 25569;
    const msPerDay = 864e5;
    if (!Number.isFinite(num) || num < 365 * 80 || num > 365 * 220) return null;
    const utcDays = Math.floor(num - epochShift);
    const dt = new Date(utcDays * msPerDay);
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  }

  function parseSheetXml(xmlText, sharedStrings) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    const rowEls = Array.from(doc.getElementsByTagName('row'));
    return rowEls.map(rEl => {
      const cells = [];
      const cEls = Array.from(rEl.getElementsByTagName('c'));
      for (const c of cEls) {
        const idx = colIdxFromRef(c.getAttribute('r') || '');
        const t = c.getAttribute('t') || '';
        let val = '';
        if (t === 'inlineStr') {
          val = Array.from(c.getElementsByTagName('t')).map(x => x.textContent || '').join('');
        } else {
          const vEl = c.getElementsByTagName('v')[0];
          const raw = vEl ? (vEl.textContent || '') : '';
          if (t === 's') val = sharedStrings[parseInt(raw, 10)] || '';
          else val = raw;
        }
        cells[idx] = val;
      }
      return cells;
    });
  }

  function parseCSV(text) {
    const rows = [];
    let cur = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ',') { cur.push(field.trim()); field = ''; }
        else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          cur.push(field.trim());
          if (cur.some(Boolean)) rows.push(cur);
          cur = []; field = '';
        } else field += ch;
      }
    }
    cur.push(field.trim());
    if (cur.some(Boolean)) rows.push(cur);
    return rows;
  }

  function normalizeYMD(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    const m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(s);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    const num = Number(s);
    if (Number.isFinite(num)) return excelSerialToYMD(num);
    return null;
  }

  const CLS_LIMITS = Object.freeze({ names: 200, nameLen: 40, maxAcc: 40 });
  const CLS_GROUPS = new Set(['living', 'fixed', 'hb', 'shared', 'transfer', 'income', 'none']);

  function validateTxCls(rows, cls, planAccCount) {
    if (!cls || typeof cls !== 'object' || Array.isArray(cls)) return { ok: false, reason: 'cls_not_object' };
    if (cls.v !== 1) return { ok: false, reason: 'cls_version' };
    if (!Array.isArray(cls.names) || cls.names.length > CLS_LIMITS.names) return { ok: false, reason: 'cls_names' };
    for (const nm of cls.names) {
      if (!nm || typeof nm !== 'object' || Array.isArray(nm)) return { ok: false, reason: 'cls_name_shape' };
      if (typeof nm.g !== 'string' || !CLS_GROUPS.has(nm.g)) return { ok: false, reason: 'cls_unknown_group' };
      if (typeof nm.n !== 'string' || nm.n.length > CLS_LIMITS.nameLen) return { ok: false, reason: 'cls_name_len' };
      if (nm.c !== undefined && nm.c !== null && (typeof nm.c !== 'string' || nm.c.length > CLS_LIMITS.nameLen)) return { ok: false, reason: 'cls_cat_len' };
      if (nm.r !== undefined && typeof nm.r !== 'boolean') return { ok: false, reason: 'cls_refund_type' };
    }
    if (!Array.isArray(cls.codes) || !Array.isArray(cls.acc)) return { ok: false, reason: 'cls_arrays' };
    const rList = Array.isArray(rows) ? rows : [];
    let hIdx = -1;
    for (let i = 0; i < Math.min(rList.length, 30); i++) {
      const r = (rList[i] || []).map(x => String(x || '').trim());
      if (r.includes('날짜') && r.includes('금액')) { hIdx = i; break; }
    }
    if (hIdx < 0) return { ok: false, reason: 'cls_no_header' };
    const dataLen = Math.max(0, rList.length - (hIdx + 1));
    if (cls.codes.length !== dataLen || cls.acc.length !== dataLen) return { ok: false, reason: 'cls_length' };
    const maxAcc = (Number.isInteger(planAccCount) && planAccCount >= 0) ? planAccCount : CLS_LIMITS.maxAcc;
    for (let i = 0; i < dataLen; i++) {
      const c = cls.codes[i];
      if (!Number.isInteger(c) || c < 0 || c >= cls.names.length) return { ok: false, reason: 'cls_code_oob' };
      const a = cls.acc[i];
      if (!Number.isInteger(a) || a < -1 || a >= maxAcc) return { ok: false, reason: 'cls_acc_oob' };
    }
    return { ok: true };
  }

  function extractTransactionsFromRows(rows, clsOpt, opts) {
    let hIdx = -1;
    for (let i = 0; i < Math.min(rows.length, 30); i++) {
      const r = (rows[i] || []).map(x => String(x || '').trim());
      if (r.includes('날짜') && r.includes('금액')) { hIdx = i; break; }
    }
    if (hIdx < 0) return [];
    const hdr = rows[hIdx].map(x => String(x || '').trim());
    const col = nameList => hdr.findIndex(h => nameList.some(n => h === n || h.includes(n)));
    const cDate = col(['날짜', '일자']);
    const cType = col(['타입', '구분', '입출금']);
    const cCat1 = col(['대분류', '카테고리']);
    const cCat2 = col(['소분류']);
    const cDesc = col(['내용', '가맹점', '내역', '적요']);
    const cAmt = col(['금액']);
    const cPay = col(['결제수단', '계좌', '통장', '카드']);

    const planAccCount = (opts && Number.isInteger(opts.planAccCount)) ? opts.planAccCount : null;
    const validCls = (clsOpt !== undefined && clsOpt !== null && validateTxCls(rows, clsOpt, planAccCount).ok) ? clsOpt : null;
    const hasNegAny = !validCls && rows.slice(hIdx + 1).some(x => Number(String((x && x[cAmt]) || '').replace(/[,원\s]/g, '')) < 0);

    const out = [];
    for (let i = hIdx + 1; i < rows.length; i++) {
      const rowIdx = i - (hIdx + 1);
      const r = rows[i] || [];
      const d = normalizeYMD(r[cDate]);
      if (!d) continue;
      const tp = cType >= 0 ? String(r[cType] || '').trim() : '';

      const rawAmt = String(r[cAmt] !== undefined ? r[cAmt] : '').replace(/[,원\s]/g, '');
      const numAmt = Math.round(Number(rawAmt));
      if (!Number.isFinite(numAmt) || numAmt === 0) continue;

      let txCls = null;
      let isRefund = false;
      if (validCls) {
        const nm = validCls.names[validCls.codes[rowIdx]];
        const accPlanIdx = validCls.acc[rowIdx];
        if (!nm || nm.g === 'income' || nm.g === 'none') continue;
        isRefund = Boolean(nm.r);
        txCls = {
          g: nm.g,
          n: nm.n,
          c: typeof nm.c === 'string' ? nm.c : '',
          r: isRefund,
          acc: accPlanIdx
        };
      } else {
        if (tp && (tp.includes('이체') || tp.includes('수입'))) continue;
        if (!tp && numAmt > 0 && hasNegAny) continue;
        if (tp && (tp.includes('환불') || (tp.includes('지출') && numAmt > 0))) isRefund = true;
      }

      const amt = Math.abs(numAmt);
      const cat1 = cCat1 >= 0 ? String(r[cCat1] || '').trim() : '';
      const cat2 = cCat2 >= 0 ? String(r[cCat2] || '').trim() : '';
      const desc = cDesc >= 0 ? String(r[cDesc] || '').trim() : (cat2 || cat1 || '결제');
      const pay = cPay >= 0 ? String(r[cPay] || '').trim() : '';

      const item = { d, m: desc, amt, cat: cat2 || cat1, cat1, cat2, pay, refund: isRefund };
      if (txCls) item.cls = txCls;
      out.push(item);
    }
    return out;
  }

  async function parseBanksaladFile(file) {
    const name = String(file.name || '').toLowerCase();
    if (name.endsWith('.csv') || name.endsWith('.txt')) {
      const buf = await file.arrayBuffer();
      let text = new TextDecoder('utf-8').decode(buf);
      if (text.includes('\uFFFD')) {
        try { text = new TextDecoder('euc-kr').decode(buf); } catch (_) {}
      }
      return extractTransactionsFromRows(parseCSV(text));
    }

    const buf = await file.arrayBuffer();
    const xmlMap = await unzipXmlMap(buf);
    const shared = [];
    if (xmlMap['xl/sharedStrings.xml']) {
      const sdoc = new DOMParser().parseFromString(xmlMap['xl/sharedStrings.xml'], 'application/xml');
      const sis = Array.from(sdoc.getElementsByTagName('si'));
      for (const si of sis) {
        shared.push(Array.from(si.getElementsByTagName('t')).map(x => x.textContent || '').join(''));
      }
    }

    const sheetKeys = Object.keys(xmlMap).filter(k => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort();
    let best = [];
    for (const sk of sheetKeys) {
      const rows = parseSheetXml(xmlMap[sk], shared);
      const txs = extractTransactionsFromRows(rows);
      if (txs.length > best.length) best = txs;
    }
    return best;
  }

  // 단가 설정(cfg)은 폰 안 통장 항목에서 전달받음(코드에 돈 숫자 하드코딩 0건)
  function classifyTransaction(tx, cfg) {
    const m = tx.m || '';
    const c = (tx.cat1 + ' ' + tx.cat2 + ' ' + tx.cat).trim();
    const pay = tx.pay || '';
    const hsUnit = (cfg && cfg.hotsixUnit) || 0;
    const smUnit = (cfg && cfg.smokeUnit) || 0;
    const gymAmt = (cfg && cfg.gymAmt) || 0;

    if (/서플라이스/i.test(m)) {
      if (hsUnit > 0 && tx.amt > 0 && (gymAmt <= 0 || tx.amt < gymAmt) && tx.amt % hsUnit === 0) {
        return { accIdx: 3, emoji: '🥤', isDeliv: 0, fixedName: null, together: tx.amt === hsUnit * 2 };
      }
      if (hsUnit === 0 && !/헬스|피트니스/i.test(c)) {
        return { accIdx: 3, emoji: '🥤', isDeliv: 0, fixedName: null, together: false };
      }
    }
    if (/헬스|피트니스|짐/i.test(m + ' ' + c)) return { accIdx: 3, emoji: '🏋️', isDeliv: 0, fixedName: '헬스장' };
    if (/보험/i.test(m + ' ' + c)) return { accIdx: 4, emoji: '🛡️', isDeliv: 0, fixedName: '보험' };
    if (/통신|SKT|KT|LGU|알뜰폰/i.test(m + ' ' + c) && !/렌탈/i.test(m)) return { accIdx: 4, emoji: '📱', isDeliv: 0, fixedName: '통신' };
    if (/YOUTUBE|유튜브/i.test(m)) return { accIdx: 4, emoji: '📺', isDeliv: 0, fixedName: '유튜브' };
    if (/월세/i.test(m + ' ' + c)) return { accIdx: 5, emoji: '🏠', isDeliv: 0, fixedName: '월세' };
    if (/전기|수도|한전/i.test(m + ' ' + c)) return { accIdx: 5, emoji: '💡', isDeliv: 0, fixedName: '전기·수도' };
    if (/CLAUDE|ANTHROPIC|클로드/i.test(m)) return { accIdx: 6, emoji: '🤖', isDeliv: 0, fixedName: '클로드' };

    if (/담배/i.test(m + ' ' + c) || (smUnit > 0 && tx.amt % smUnit === 0 && /편의점|GS25|CU|세븐|이마트24/i.test(m))) {
      return { accIdx: 1, emoji: '🚬', isDeliv: 0, fixedName: null };
    }
    if (/스터디카페|카공|독서실/i.test(m + ' ' + c)) {
      return { accIdx: 1, emoji: '📚', isDeliv: 0, fixedName: null };
    }
    if (/편의점|GS25|CU|세븐일레븐|이마트24/i.test(m + ' ' + c)) {
      return { accIdx: 1, emoji: '🏪', isDeliv: 0, fixedName: null };
    }
    if (/데이트|방귀/i.test(c + ' ' + pay)) {
      return { accIdx: 2, emoji: '💑', isDeliv: 0, fixedName: null };
    }
    if (/주유|교통|택시|주차|버스|지하철/i.test(m + ' ' + c)) {
      return { accIdx: 3, emoji: '🚗', isDeliv: 0, fixedName: null };
    }
    const isDeliv = /배달의민족|배민|쿠팡이츠|요기요|땡겨요/i.test(m + ' ' + c) ? 1 : 0;
    if (isDeliv || /식비|식당|외식|카페|커피|김밥|치킨|버거|점심|저녁/i.test(m + ' ' + c)) {
      return { accIdx: 0, emoji: '🍚', isDeliv, fixedName: null };
    }
    return { accIdx: 0, emoji: '💵', isDeliv: 0, fixedName: null };
  }

  root.HBOCR = { CAPTURE_TARGETS, parseCaptureText, recognizeCaptureImage };
  root.HBXlsx = { parseBanksaladFile, classifyTransaction, parseCSV, normalizeYMD, extractTransactionsFromRows, validateTxCls };
})(typeof self !== 'undefined' ? self : this);
