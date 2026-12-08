// ==UserScript==
// @name         东亚银行电子结单批量下载
// @namespace    chase.bea-estatement-downloader
// @version      0.5.0
// @description  在东亚银行（BEA Online）「查阅电子结单/电子通知书」页面批量串行下载 PDF，支持跨年份下载、下载最新、全部账户最新、全部卡未上传一键补齐、登录后直达结单页、关联个人账单站自动标重与下载后自动推送入库，以及登录页 Bitwarden 自动填充兼容。
// @license      MIT
// @match        https://online.hkbea.com/onlinebanking/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
// @homepageURL  https://github.com/chasezhang1999/bea-estatement-downloader
// @supportURL   https://github.com/chasezhang1999/bea-estatement-downloader/issues
// @updateURL    https://raw.githubusercontent.com/chasezhang1999/bea-estatement-downloader/main/bea-estatement-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/chasezhang1999/bea-estatement-downloader/main/bea-estatement-downloader.user.js
// ==/UserScript==

(() => {
  'use strict';

  const DOWNLOAD_DELAY_MS = 1200;
  const PDF_CAPTURE_TIMEOUT_MS = 25000;
  const PDF_AFTER_XHR_GRACE_MS = 4000;
  const LIST_LOAD_TIMEOUT_MS = 12000;
  const REVOKE_DELAY_MS = 15000;
  const MAX_CONSECUTIVE_ERRORS = 2;
  const STYLE_ID = 'bea-dl-style';
  const BAR_ID = 'bea-dl-bar';
  const FLOAT_ID = 'bea-dl-float';
  const STORAGE_AUTO_JUMP = 'bea_dl_auto_jump';
  const SESSION_AUTO_JUMPED = 'bea_dl_auto_jumped';
  const GM_CARDS_SITE_URL = 'cardsSiteUrl';
  const GM_CARDS_AUTO_PUSH = 'cardsAutoPush';

  const EN_MONTHS = {
    jan: '01', january: '01',
    feb: '02', february: '02',
    mar: '03', march: '03',
    apr: '04', april: '04',
    may: '05',
    jun: '06', june: '06',
    jul: '07', july: '07',
    aug: '08', august: '08',
    sep: '09', sept: '09', september: '09',
    oct: '10', october: '10',
    nov: '11', november: '11',
    dec: '12', december: '12',
  };

  function cleanText(text) {
    return String(text || '')
      .replace(/[\u00a0\s]+/g, ' ')
      .trim();
  }

  function sanitizeFilenamePart(text, maxLen = 110) {
    return cleanText(text)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .slice(0, maxLen)
      .trim();
  }

  function parseDateLabel(rawDate) {
    const text = cleanText(rawDate);
    if (!text) return 'unknown-date';

    // 2026年11月5日 / 2026 年 11 月 05 日
    let m = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号]?/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // 2026年11月
    m = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}`;
    }

    // YYYY/MM/DD or YYYY-MM-DD
    m = text.match(/(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // DD/MM/YYYY or DD-MM-YYYY
    m = text.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](20\d{2})/);
    if (m) {
      return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }

    // 05 Nov 2026 / 5 November 2026
    m = text.match(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(20\d{2})/);
    if (m && EN_MONTHS[m[2].toLowerCase()]) {
      return `${m[3]}-${EN_MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
    }

    // Nov 05, 2026
    m = text.match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(20\d{2})/);
    if (m && EN_MONTHS[m[1].toLowerCase()]) {
      return `${m[3]}-${EN_MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`;
    }

    return sanitizeFilenamePart(text, 40) || 'unknown-date';
  }

  function extractYearText(text) {
    const cleaned = cleanText(text);
    const m = cleaned.match(/^(20\d{2})\s*年?$/);
    return m ? m[1] : null;
  }

  function extractResultYear(text) {
    const cleaned = cleanText(text);
    const m = cleaned.match(/(20\d{2})/);
    return m ? m[1] : '';
  }

  function formatAccountPrefix(name, number) {
    const n = sanitizeFilenamePart(name, 60);
    const no = sanitizeFilenamePart(number, 40);
    if (n && no && !n.includes(no)) return `${n} ${no}`;
    return n || no || 'BEA_Account';
  }

  function createFilenameAllocator(sharedCounts = new Map()) {
    return (accountPrefix, dateStr, docType) => {
      const acc = sanitizeFilenamePart(accountPrefix, 95) || 'BEA_Account';
      const date = sanitizeFilenamePart(dateStr, 24) || 'unknown-date';
      const type = sanitizeFilenamePart(docType, 40);
      const base = type ? `${acc}_${date}_${type}` : `${acc}_${date}`;
      const count = (sharedCounts.get(base) || 0) + 1;
      sharedCounts.set(base, count);
      return count === 1 ? `${base}.pdf` : `${base}_${count}.pdf`;
    };
  }

  function isPdfBuffer(buffer) {
    if (!buffer || buffer.byteLength < 5) return false;
    const limit = Math.min(buffer.byteLength, 2048);
    const bytes = new Uint8Array(buffer, 0, limit);
    // PDF spec allows %PDF- to appear within the leading header window (BEA prepends an ASCII banner).
    for (let i = 0; i <= bytes.length - 5; i++) {
      if (
        bytes[i] === 0x25 &&     // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2d    // -
      ) {
        return true;
      }
    }
    return false;
  }

  const CONFIRM_BTN_RE = /^(確定|确定|確認|确认|搜尋|搜索|套用|查詢|查询|Search|Apply|Confirm|OK)$/i;

  function isConfirmButtonLabel(text) {
    return CONFIRM_BTN_RE.test(cleanText(text));
  }

  function listMatchesYear(items, year) {
    if (!year || !items || items.length === 0) return true;
    return items.some((it) => String(it.dateStr || '').startsWith(year));
  }

  function formatYearsSummary(yearsWithData) {
    if (!yearsWithData || yearsWithData.length === 0) return '无记录';
    if (yearsWithData.length <= 3) return yearsWithData.join('、');
    return `${yearsWithData[0]}–${yearsWithData[yearsWithData.length - 1]}，共 ${yearsWithData.length} 年`;
  }

  function extractLast4Digits(text) {
    const matches = String(text || '').match(/\d{4,}/g);
    if (!matches || matches.length === 0) return '';
    return matches[matches.length - 1].slice(-4);
  }

  function normalizeCardsSiteUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.origin;
    } catch (_) {
      return '';
    }
  }

  function buildUploadedIndex(statementsObj) {
    const exactKeys = new Set();
    const ymKeys = new Set();
    const digitsSet = new Set();
    let count = 0;
    for (const st of Object.values(statementsObj || {})) {
      if (!st || st.x) continue;
      const digits = extractLast4Digits(st.digits);
      const dm = String(st.statementDate || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
      if (!digits || !dm) continue;
      const ym = dm[1];
      digitsSet.add(digits);
      ymKeys.add(`${digits}|${ym}`);
      if (dm[2]) exactKeys.add(`${digits}|${ym}-${dm[2]}`);
      count++;
    }
    return { exactKeys, ymKeys, digitsSet, count };
  }

  function isStatementDocType(docType) {
    const t = cleanText(docType);
    return !t || !/通知[書书]|advice|notice/i.test(t);
  }

  function isCreditCardAccount(acc, index = null) {
    if (!acc) return false;
    const label = `${acc.name || ''} ${acc.number || ''} ${acc.prefix || ''}`;
    const digits = extractLast4Digits(acc.number || acc.prefix || '');
    if (digits && index?.digitsSet?.has(digits)) return true;
    if (/信用卡|萬事達|万事达|Mastercard|Visa|銀聯|银联|UnionPay|Credit\s*Card|JCB|World|鑽石|钻石|白金|GOAL|i-Titanium/i.test(label)) {
      return true;
    }
    return /\b\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4}\b/.test(label);
  }

  function isUploadedInIndex(index, accountLabel, dateStr, docType = '') {
    if (!index || index.count === 0 || !isStatementDocType(docType)) return false;
    const digits = extractLast4Digits(accountLabel);
    if (!digits) return false;
    const m = String(dateStr || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
    if (!m) return false;
    const ym = m[1];
    if (m[2] && index.exactKeys.has(`${digits}|${ym}-${m[2]}`)) return true;
    return index.ymKeys.has(`${digits}|${ym}`);
  }

  // Export pure helpers for Node.js unit tests without affecting browser runtime.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      cleanText,
      sanitizeFilenamePart,
      parseDateLabel,
      extractYearText,
      extractResultYear,
      formatAccountPrefix,
      createFilenameAllocator,
      isPdfBuffer,
      isConfirmButtonLabel,
      listMatchesYear,
      formatYearsSummary,
      extractLast4Digits,
      normalizeCardsSiteUrl,
      buildUploadedIndex,
      isStatementDocType,
      isCreditCardAccount,
      isUploadedInIndex,
    };
    return;
  }

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  function gmGet(key, fallback = '') {
    try {
      return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch (_) {}
  }

  function isAutoPushEnabled() {
    return gmGet(GM_CARDS_AUTO_PUSH, true) !== false;
  }

  function setAutoPushEnabled(enabled) {
    gmSet(GM_CARDS_AUTO_PUSH, Boolean(enabled));
  }

  async function toBase64(data) {
    const buf = data instanceof ArrayBuffer
      ? data
      : (typeof data?.arrayBuffer === 'function' ? await data.arrayBuffer() : data);
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function pushPdfToCardsSite(data, filename) {
    return new Promise((resolve) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || !isAutoPushEnabled() || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ skipped: true });
        return;
      }
      Promise.resolve(toBase64(data)).then((pdfBase64) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: `${siteUrl}/api/statement/import`,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ filename, pdfBase64, source: 'userscript' }),
          anonymous: false,
          timeout: 30000,
          onload(res) {
            if (res.status === 401 || res.status === 403) {
              resolve({ ok: false, authRequired: true, message: '账单站未登录' });
              return;
            }
            let parsed = null;
            try { parsed = JSON.parse(res.responseText); } catch (_) {}
            if (res.status < 200 || res.status >= 300 || !parsed?.ok) {
              resolve({ ok: false, message: parsed?.error || `HTTP ${res.status}` });
              return;
            }
            resolve({
              ok: true,
              imported: Number(parsed.imported || 0),
              updated: Number(parsed.updated || 0),
              alreadyExists: !parsed.unsupported && Number(parsed.imported || 0) === 0 && Number(parsed.updated || 0) === 0 && Number(parsed.skipped || 0) > 0,
              unsupported: Boolean(parsed.unsupported),
              resolvedPending: Number(parsed.resolvedPending || 0),
            });
          },
          onerror() { resolve({ ok: false, message: '连接失败' }); },
          ontimeout() { resolve({ ok: false, message: '超时' }); },
        });
      }).catch((e) => resolve({ ok: false, message: e?.message || '编码失败' }));
    });
  }

  function formatPushRowStatus(pushRes, filename) {
    if (!pushRes || pushRes.skipped) return { state: 'ok', text: '已保存', title: filename };
    if (pushRes.ok) {
      if (pushRes.imported > 0) return { state: 'ok', text: '已推送入库', title: `${filename}（已自动入库账单站）` };
      if (pushRes.updated > 0) return { state: 'ok', text: '已推送更新', title: `${filename}（已更新账单站记录）` };
      if (pushRes.alreadyExists) return { state: 'uploaded', text: '已保存·站内已有', title: `${filename}（账单站中已存在）` };
      if (pushRes.unsupported) return { state: 'ok', text: '已保存(非信用卡)', title: `${filename}（非信用卡结单，仅本地保存）` };
      return { state: 'ok', text: '已保存', title: filename };
    }
    if (pushRes.authRequired) return { state: 'ok', text: '已保存(未登录)', title: `${filename}（账单站未登录，点按钮登录后重试）` };
    return { state: 'ok', text: '已保存(推送失败)', title: `${filename}（推送失败：${pushRes.message || '未知错误'}）` };
  }

  function appendPushSummary(baseText, stats) {
    if (!stats) return baseText;
    const parts = [];
    if (stats.imported > 0) parts.push(`推送入库 ${stats.imported}`);
    if (stats.updated > 0) parts.push(`更新 ${stats.updated}`);
    if (stats.authRequired) parts.push('账单站未登录未推送');
    else if (stats.failed > 0) parts.push(`推送失败 ${stats.failed}`);
    return parts.length > 0 ? `${baseText} · ${parts.join('，')}` : baseText;
  }

  function fetchCardsUploadedIndex(siteUrl) {
    return new Promise((resolve) => {
      if (!siteUrl || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ ok: false, reason: 'unconfigured' });
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: `${siteUrl}/api/state`,
        anonymous: false,
        timeout: 10000,
        onload(res) {
          if (res.status === 401 || res.status === 403) {
            resolve({ ok: false, authRequired: true });
            return;
          }
          if (res.status < 200 || res.status >= 300) {
            resolve({ ok: false, reason: `HTTP ${res.status}` });
            return;
          }
          try {
            const parsed = JSON.parse(res.responseText);
            resolve({ ok: true, index: buildUploadedIndex(parsed?.data?.statements || {}) });
          } catch (_) {
            resolve({ ok: false, reason: '解析失败' });
          }
        },
        onerror() { resolve({ ok: false, reason: '连接失败' }); },
        ontimeout() { resolve({ ok: false, reason: '超时' }); },
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Runtime hooks: passively observe BEA XHR list/pdf calls, and intercept
  // pageWin.open + pageWin.URL.createObjectURL ONLY while capturing.
  // ---------------------------------------------------------------------------
  const runtime = {
    origOpen: pageWin.open.bind(pageWin),
    origCreateObjectURL: pageWin.URL.createObjectURL.bind(pageWin.URL),
    origRevokeObjectURL: pageWin.URL.revokeObjectURL.bind(pageWin.URL),
    blobCache: new Map(), // blobUrl -> Blob
    listSeq: 0,
    listWaiters: new Set(),
    activeCapture: null,
  };

  function isBlobLike(obj) {
    return Boolean(obj && (obj instanceof pageWin.Blob || obj instanceof Blob || (typeof obj.size === 'number' && typeof obj.slice === 'function')));
  }

  function installRuntimeHooks() {
    if (pageWin.__beaDlHooksInstalled) return;
    pageWin.__beaDlHooksInstalled = true;

    const origXhrOpen = pageWin.XMLHttpRequest.prototype.open;
    const origXhrSend = pageWin.XMLHttpRequest.prototype.send;

    pageWin.XMLHttpRequest.prototype.open = function (method, url) {
      this.__beaDlUrl = String(url || '');
      return origXhrOpen.apply(this, arguments);
    };

    pageWin.XMLHttpRequest.prototype.send = function () {
      const url = this.__beaDlUrl || '';
      const isPdf = /operationType=.*\/pdf/i.test(url) || /\/pdf(\?|$)/i.test(url);
      const isList = !isPdf && /operationType=.*(List|list|Notification|Notice)/i.test(url);

      if (isList) {
        const notifyList = () => {
          runtime.listSeq += 1;
          for (const fn of [...runtime.listWaiters]) {
            fn(runtime.listSeq, this.status);
          }
        };
        this.addEventListener('load', notifyList, { once: true });
        this.addEventListener('error', notifyList, { once: true });
      }

      if (isPdf) {
        const notifyPdfXhrDone = (isErr) => {
          if (runtime.activeCapture) {
            runtime.activeCapture.onPdfXhrDone(isErr, this.status);
          }
        };
        this.addEventListener('load', () => notifyPdfXhrDone(this.status < 200 || this.status >= 300), { once: true });
        this.addEventListener('error', () => notifyPdfXhrDone(true), { once: true });
      }
      return origXhrSend.apply(this, arguments);
    };

    pageWin.URL.createObjectURL = function (obj) {
      const url = runtime.origCreateObjectURL(obj);
      if (isBlobLike(obj)) {
        runtime.blobCache.set(url, obj);
        setTimeout(() => runtime.blobCache.delete(url), 60000);
        if (runtime.activeCapture) {
          runtime.activeCapture.onBlobCreated(obj, url);
        }
      }
      return url;
    };

    pageWin.open = function () {
      if (!runtime.activeCapture) {
        return runtime.origOpen.apply(pageWin, arguments);
      }
      const capture = runtime.activeCapture;
      const handleUrl = (u) => {
        if (u && typeof u === 'string') {
          capture.onPopupUrl(u);
        }
      };
      if (typeof arguments[0] === 'string' && arguments[0]) {
        handleUrl(arguments[0]);
      }

      const fakeDoc = document.implementation.createHTMLDocument('');
      fakeDoc.open = () => fakeDoc;
      fakeDoc.write = (html) => {
        const m = String(html || '').match(/blob:https?:\/\/[^\s"'<>]+/i);
        if (m) handleUrl(m[0]);
      };
      fakeDoc.writeln = fakeDoc.write;
      fakeDoc.close = () => {};

      const locStub = {
        _href: 'about:blank',
        get href() { return this._href; },
        set href(v) { this._href = String(v || ''); handleUrl(this._href); },
        assign(v) { this.href = v; },
        replace(v) { this.href = v; },
        toString() { return this._href; },
      };

      return {
        closed: false,
        opener: pageWin,
        document: fakeDoc,
        focus() {},
        blur() {},
        close() { this.closed = true; },
        resizeTo() {},
        moveTo() {},
        addEventListener() {},
        removeEventListener() {},
        postMessage() {},
        get location() { return locStub; },
        set location(v) { locStub.href = v; },
      };
    };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function waitForCondition(predicate, timeoutMs, signal, pollMs = 80) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const val = predicate();
      if (val) return val;
      await sleep(pollMs, signal);
    }
    return null;
  }

  function waitForListXhr(prevSeq, timeoutMs, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (runtime.listSeq > prevSeq) {
        resolve(true);
        return;
      }
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(timer);
        runtime.listWaiters.delete(onList);
        signal?.removeEventListener('abort', onAbort);
      };
      const onList = (seq) => {
        if (!settled && seq > prevSeq) {
          cleanup();
          resolve(true);
        }
      };
      const onAbort = () => {
        if (!settled) {
          cleanup();
          reject(new DOMException('Aborted', 'AbortError'));
        }
      };
      const timer = setTimeout(() => {
        if (!settled) {
          cleanup();
          resolve(false);
        }
      }, timeoutMs);
      runtime.listWaiters.add(onList);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function triggerBlobDownload(blob, filename) {
    const url = runtime.origCreateObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => runtime.origRevokeObjectURL(url), REVOKE_DELAY_MS);
  }

  async function capturePdfByClick(rowEl, signal) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    return new Promise((resolve, reject) => {
      let settled = false;
      let graceTimer = null;

      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(hardTimer);
        clearTimeout(graceTimer);
        signal?.removeEventListener('abort', onAbort);
        if (runtime.activeCapture === capture) {
          runtime.activeCapture = null;
        }
        if (err) reject(err);
        else resolve(result);
      };

      const acceptBlob = async (blob, url) => {
        if (settled) return;
        try {
          const head = await blob.slice(0, 2048).arrayBuffer();
          const looksPdf = isPdfBuffer(head) || (blob.type === 'application/pdf' && blob.size >= 1024);
          if (!looksPdf) return;
          if (url) {
            setTimeout(() => runtime.origRevokeObjectURL(url), REVOKE_DELAY_MS);
          }
          finish(null, blob);
        } catch (_) {
          // Ignore non-PDF or unreadable blobs.
        }
      };

      const capture = {
        onBlobCreated(blob, url) {
          if (blob.type === 'application/pdf' || blob.size >= 1024) {
            acceptBlob(blob, url);
          }
        },
        onPopupUrl(url) {
          if (settled) return;
          const cached = runtime.blobCache.get(url);
          if (cached) {
            acceptBlob(cached, url);
          }
        },
        onPdfXhrDone(isErr, status) {
          if (settled) return;
          if (isErr) {
            finish(new Error(`接口异常 (HTTP ${status || 0})`));
            return;
          }
          clearTimeout(graceTimer);
          graceTimer = setTimeout(() => {
            finish(new Error('未捕获到 PDF 数据'));
          }, PDF_AFTER_XHR_GRACE_MS);
        },
      };

      const onAbort = () => finish(new DOMException('Aborted', 'AbortError'));
      const hardTimer = setTimeout(() => finish(new Error('下载超时')), PDF_CAPTURE_TIMEOUT_MS);

      signal?.addEventListener('abort', onAbort, { once: true });
      runtime.activeCapture = capture;

      try {
        rowEl.click();
      } catch (err) {
        finish(err);
      }
    });
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID} {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin: 12px 24px 8px;
        padding: 7px 10px;
        background: #faf9f8;
        border: 1px solid #e4dfdc;
        border-radius: 6px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        font-size: 12px;
        color: #2c2c2c;
        line-height: 1.4;
      }
      #${BAR_ID} .bea-dl-btn {
        appearance: none;
        border: 1px solid #d92708;
        background: #d92708;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 4px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .bea-dl-btn:hover:not(:disabled) {
        background: #bc2006;
        border-color: #bc2006;
      }
      #${BAR_ID} .bea-dl-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .bea-dl-link {
        appearance: none;
        border: 1px solid #d2ccc8;
        background: #fff;
        color: #333;
        font-size: 12px;
        padding: 4px 8px;
        border-radius: 4px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .bea-dl-link:hover:not(:disabled) {
        background: #f2efed;
      }
      #${BAR_ID} .bea-dl-link:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .bea-dl-btn.is-stop,
      #${BAR_ID} .bea-dl-link.is-stop {
        background: #4b4b4b;
        border-color: #4b4b4b;
        color: #fff;
        font-weight: 500;
      }
      #${BAR_ID} .bea-dl-btn.is-stop:hover,
      #${BAR_ID} .bea-dl-link.is-stop:hover {
        background: #333;
        border-color: #333;
      }
      #${BAR_ID} .bea-dl-sep {
        width: 1px;
        height: 14px;
        background: #dfd9d6;
      }
      #${BAR_ID} .bea-dl-status {
        margin-left: auto;
        color: #555;
        font-variant-numeric: tabular-nums;
      }
      #${BAR_ID} .bea-dl-status.is-error { color: #b42318; }
      #${BAR_ID} .bea-dl-status.is-done { color: #157347; }
      .bea-dl-cb {
        flex: 0 0 auto;
        width: 14px;
        height: 14px;
        margin: 0 12px 0 0;
        cursor: pointer;
        accent-color: #d92708;
      }
      .bea-dl-tag {
        flex: 0 0 auto;
        margin-left: 8px;
        font-size: 11px;
        white-space: nowrap;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", Arial, sans-serif;
        font-variant-numeric: tabular-nums;
      }
      .bea-dl-tag.is-loading { color: #666; }
      .bea-dl-tag.is-ok { color: #157347; }
      .bea-dl-tag.is-uploaded { color: #0f766e; }
      .bea-dl-tag.is-err { color: #b42318; }
      #${BAR_ID} .bea-dl-link.is-warn {
        border-color: #d97706;
        color: #b45309;
      }
      #${BAR_ID} .bea-dl-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: #555;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      #${BAR_ID} .bea-dl-opt input {
        margin: 0;
        cursor: pointer;
        accent-color: #d92708;
      }
      #${FLOAT_ID} {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9999;
        display: flex;
        align-items: center;
        padding: 4px 6px;
        background: #fff;
        border: 1px solid #e4dfdc;
        border-radius: 999px;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
      }
      #${FLOAT_ID} button {
        appearance: none;
        border: 1px solid #d92708;
        background: #d92708;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${FLOAT_ID} button:hover {
        background: #bc2006;
        border-color: #bc2006;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function isOnLoginPage() {
    return (
      location.hash.includes('/login') ||
      Boolean(document.getElementById('account-input') || document.getElementById('account-pin-input'))
    );
  }

  function enhanceLoginInputs() {
    if (!isOnLoginPage()) return;
    try {
      sessionStorage.removeItem(SESSION_AUTO_JUMPED);
    } catch (_) {}
    if (document.oncontextmenu) document.oncontextmenu = null;
    if (document.body?.oncontextmenu) document.body.oncontextmenu = null;

    const userInput = document.getElementById('account-input');
    if (userInput) {
      if (userInput.getAttribute('autocomplete') !== 'username') {
        userInput.setAttribute('autocomplete', 'username');
      }
      if (!userInput.getAttribute('aria-label')) {
        userInput.setAttribute('aria-label', 'username');
      }
    }

    const pinInput = document.getElementById('account-pin-input');
    if (pinInput) {
      if (pinInput.getAttribute('autocomplete') !== 'current-password') {
        pinInput.setAttribute('autocomplete', 'current-password');
      }
      if (!pinInput.getAttribute('aria-label')) {
        pinInput.setAttribute('aria-label', 'password');
      }
    }
  }

  function installLoginAutofillHelpers() {
    if (pageWin.__beaDlLoginHelpersInstalled) return;
    pageWin.__beaDlLoginHelpersInstalled = true;

    const allowEventOnLogin = (e) => {
      if (isOnLoginPage()) {
        e.stopImmediatePropagation();
      }
    };
    pageWin.addEventListener('contextmenu', allowEventOnLogin, true);
    pageWin.addEventListener('paste', allowEventOnLogin, true);
  }

  // ---------------------------------------------------------------------------
  // Post-login auto-navigation to e-Statement page
  // ---------------------------------------------------------------------------
  let autoJumpInFlight = false;
  let floatShortcutEl = null;

  function isAutoJumpEnabled() {
    try {
      return localStorage.getItem(STORAGE_AUTO_JUMP) !== '0';
    } catch (_) {
      return true;
    }
  }

  function setAutoJumpEnabled(val) {
    try {
      localStorage.setItem(STORAGE_AUTO_JUMP, val ? '1' : '0');
    } catch (_) {}
    if (ui?.autoJumpCb) ui.autoJumpCb.checked = val;
  }

  function isTrulyVisible(el) {
    if (!el || el.offsetParent === null) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  }

  function findSidebarLink(regex) {
    const candidates = document.querySelectorAll('a, li, div, span, p, button');
    let best = null;
    let bestScore = -1;
    for (const el of candidates) {
      if (el.children.length > 2 || !isTrulyVisible(el)) continue;
      if (el.closest(`#${BAR_ID}, #${FLOAT_ID}`)) continue;
      const text = cleanText(el.textContent);
      if (!text || text.length > 40 || !regex.test(text)) continue;
      let depth = 0;
      for (let p = el.parentElement; p; p = p.parentElement) depth++;
      const score = (el.children.length === 0 ? 1000 : 0) + depth;
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return best;
  }

  function isLoggedInShellVisible() {
    if (isOnLoginPage()) return false;
    return Boolean(
      findSidebarLink(/查[閱阅]電子結單|查[閱阅]电子结单|賬戶概覽|账户概览|Account\s*Overview/i) &&
      findSidebarLink(/^(登出|Logout|Log\s*out)$/i)
    );
  }

  async function goToEstatementPage() {
    if (location.hash.includes('electronic-notification')) return true;
    const link = findSidebarLink(/查[閱阅]電子結單|查[閱阅]电子结单|View\s*e-?Statement/i);
    if (link) {
      link.click();
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 80));
        if (location.hash.includes('electronic-notification')) return true;
      }
    }
    pageWin.location.hash = '#/account-service/electronic-notification';
    return true;
  }

  function syncQuickShortcut() {
    if (isOnLoginPage() || isOnNotificationPage() || !isLoggedInShellVisible()) {
      if (floatShortcutEl?.isConnected) floatShortcutEl.remove();
      return;
    }

    injectStyles();
    if (!floatShortcutEl) {
      floatShortcutEl = document.createElement('div');
      floatShortcutEl.id = FLOAT_ID;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '直达电子结单';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '跳转中…';
        try {
          await goToEstatementPage();
        } finally {
          btn.disabled = false;
          btn.textContent = '直达电子结单';
        }
      });
      floatShortcutEl.append(btn);
    }
    if (!floatShortcutEl.isConnected && document.body) {
      document.body.append(floatShortcutEl);
    }

    if (isAutoJumpEnabled() && !autoJumpInFlight) {
      let alreadyJumped = false;
      try {
        alreadyJumped = sessionStorage.getItem(SESSION_AUTO_JUMPED) === '1';
      } catch (_) {}
      if (!alreadyJumped) {
        autoJumpInFlight = true;
        try {
          sessionStorage.setItem(SESSION_AUTO_JUMPED, '1');
        } catch (_) {}
        goToEstatementPage().finally(() => {
          autoJumpInFlight = false;
        });
      }
    }
  }

  function isOnNotificationPage() {
    return (
      location.hash.includes('electronic-notification') ||
      Boolean(document.querySelector('.acct-select') && (document.querySelector('.date-result') || document.querySelector('.date-row')))
    );
  }

  function getCurrentAccountInfo() {
    const box = document.querySelector('.acct-select');
    const name = cleanText(box?.querySelector('.acct-dp-label p, .acct-dp-label')?.textContent || '');
    const number = cleanText(box?.querySelector('.acct-dp-no span, .acct-dp-no')?.textContent || '');
    return {
      name,
      number,
      prefix: formatAccountPrefix(name, number),
      key: `${name}|${number}`,
    };
  }

  function getDisplayedYear() {
    const dr = document.querySelector('.date-result');
    const fromResult = extractResultYear(dr?.textContent || '');
    if (fromResult) return fromResult;
    const sel = document.querySelector('.dropdown-box:not(.acct-select) .dropdown-selection');
    return extractResultYear(sel?.textContent || '');
  }

  function getActiveTabLabel() {
    const activeTabs = [...document.querySelectorAll('.round-tab.active, [role="tab"][aria-selected="true"], button.active')]
      .filter((el) => !el.closest(`#${BAR_ID}`) && !el.closest('.item-content'))
      .map((el) => cleanText(el.textContent))
      .filter(Boolean);
    if (activeTabs.length > 0) return activeTabs[0];
    // Fallback: BEA top Electronic Statement / Advice pill tabs
    const pills = [...document.querySelectorAll('button, [role="button"], p, div')].filter((el) => {
      if (el.children.length > 1 || el.closest(`#${BAR_ID}`)) return false;
      const t = cleanText(el.textContent);
      return /^(電子結單|电子结单|e-Statement|電子通知書|电子通知书|e-Advice)$/i.test(t);
    });
    const active = pills.find((el) => /active|brand|primary|selected/i.test(el.className) || el.getAttribute('aria-selected') === 'true');
    return active ? cleanText(active.textContent) : '';
  }

  function readStatementItems() {
    const nodes = [...document.querySelectorAll('.date-row .date-item')];
    return nodes.map((el) => {
      const ps = [...el.querySelectorAll('p')];
      const rawDate = cleanText(ps[0]?.textContent || '');
      const docType = cleanText(ps[1]?.textContent || '');
      const dateStr = parseDateLabel(rawDate);
      return {
        el,
        rawDate,
        dateStr,
        docType,
        checkbox: el.querySelector(':scope > .bea-dl-cb'),
        statusEl: el.querySelector(':scope > .bea-dl-tag'),
      };
    });
  }

  function setRowStatus(el, state, text, title = '') {
    const tag = el?.querySelector(':scope > .bea-dl-tag');
    if (!tag) return;
    tag.className = 'bea-dl-tag' + (state ? ` is-${state}` : '');
    tag.textContent = text;
    tag.title = title;
  }

  // ---------------------------------------------------------------------------
  // Account & Year dropdown automation helpers
  // ---------------------------------------------------------------------------
  function getVisibleAcctItems() {
    const box = document.querySelector('.acct-select');
    if (!box) return [];
    return [...box.querySelectorAll('.dropdown-item')].filter((el) => el.offsetParent !== null);
  }

  function extractAccountItemInfo(itemEl) {
    const texts = [...itemEl.querySelectorAll('p, span, div')]
      .filter((el) => el.children.length === 0)
      .map((el) => cleanText(el.textContent))
      .filter(Boolean);
    const unique = [...new Set(texts)];
    if (unique.length >= 2) {
      return {
        name: unique[0],
        number: unique[1],
        prefix: formatAccountPrefix(unique[0], unique[1]),
        key: `${unique[0]}|${unique[1]}`,
      };
    }
    const raw = cleanText(itemEl.textContent);
    return { name: raw, number: '', prefix: formatAccountPrefix(raw, ''), key: raw };
  }

  async function ensureAccountDropdownOpen(signal) {
    let items = getVisibleAcctItems();
    if (items.length > 0) return items;
    const trigger = document.querySelector('.acct-select .acct-dp-label, .acct-select .acct-dp-wrapper');
    if (!trigger) return [];
    trigger.click();
    items = await waitForCondition(() => {
      const found = getVisibleAcctItems();
      return found.length > 0 ? found : null;
    }, 2500, signal);
    return items || [];
  }

  async function closeAccountDropdown(signal) {
    if (getVisibleAcctItems().length === 0) return;
    const trigger = document.querySelector('.acct-select .acct-dp-label, .acct-select .acct-dp-wrapper');
    if (trigger) {
      trigger.click();
      await sleep(180, signal);
    }
  }

  function isSameAccount(a, b) {
    if (!a || !b) return false;
    if (a.number && b.number) return a.number === b.number;
    return a.key === b.key;
  }

  async function switchAccountTo(targetAccount, signal) {
    if (isSameAccount(getCurrentAccountInfo(), targetAccount)) return true;
    const items = await ensureAccountDropdownOpen(signal);
    const target = items.find((el) => isSameAccount(extractAccountItemInfo(el), targetAccount));
    if (!target) {
      await closeAccountDropdown(signal);
      return false;
    }
    const prevSeq = runtime.listSeq;
    target.click();
    await waitForListXhr(prevSeq, LIST_LOAD_TIMEOUT_MS, signal);
    await sleep(380, signal);
    return true;
  }

  function findFilterToggle() {
    const byAria = document.querySelector(
      '[aria-label="搜尋和篩選"], [aria-label="搜索和筛选"], [aria-label="Search and Filter"]'
    );
    if (byAria) return byAria;
    return [...document.querySelectorAll('[role="button"], button, div')].find(
      (el) => el.children.length <= 2 && /^(搜尋和篩選|搜索和筛选|Search and Filter)$/i.test(cleanText(el.textContent))
    ) || null;
  }

  function findYearDropdownBox() {
    const boxes = [...document.querySelectorAll('.dropdown-box:not(.acct-select)')].filter(
      (el) => el.offsetParent !== null
    );
    return boxes.find((el) => /20\d{2}/.test(el.textContent)) || boxes[0] || null;
  }

  function getVisibleYearItems() {
    const box = findYearDropdownBox();
    const scope = box || document;
    return [...scope.querySelectorAll('.dropdown-item')]
      .filter((el) => el.offsetParent !== null && !el.closest('.acct-select') && extractYearText(el.textContent));
  }

  async function ensureFilterPanelOpen(signal) {
    let yearBox = findYearDropdownBox();
    if (yearBox) return { yearBox, openedByUs: false };
    const toggle = findFilterToggle();
    if (!toggle) return { yearBox: null, openedByUs: false };
    toggle.click();
    yearBox = await waitForCondition(() => findYearDropdownBox(), 2500, signal);
    return { yearBox, openedByUs: Boolean(yearBox) };
  }

  async function ensureYearDropdownOpen(signal) {
    let items = getVisibleYearItems();
    if (items.length > 0) return items;
    const { yearBox } = await ensureFilterPanelOpen(signal);
    if (!yearBox) return [];
    const trigger = yearBox.querySelector('.dropdown-wrapper, .dropdown-selection, .acct-dp-label, .dropdown-label, .select-box, [role="button"], [role="combobox"], input')
      || yearBox.firstElementChild
      || yearBox;
    trigger.click();
    items = await waitForCondition(() => {
      const found = getVisibleYearItems();
      return found.length > 0 ? found : null;
    }, 2500, signal);
    return items || [];
  }

  function findFilterConfirmButton() {
    const yearBox = findYearDropdownBox();
    if (!yearBox) return null;
    const toggle = findFilterToggle();
    let scope = yearBox.parentElement;
    for (let depth = 0; depth < 6 && scope && scope !== document.body; depth++) {
      const candidates = [...scope.querySelectorAll('button, [role="button"], div, p, span')].filter((el) => {
        if (el.offsetParent === null) return false;
        if (el.closest(`#${BAR_ID}`)) return false;
        if (toggle && (el === toggle || el.contains(toggle))) return false;
        if (el.children.length > 2) return false;
        return isConfirmButtonLabel(el.textContent);
      });
      if (candidates.length > 0) {
        const best = candidates.find((el) => el.tagName === 'BUTTON' || el.getAttribute('role') === 'button')
          || candidates[candidates.length - 1];
        return best.closest('button, [role="button"]') || best;
      }
      scope = scope.parentElement;
    }
    return null;
  }

  async function selectYearAndWait(year, signal) {
    if (getDisplayedYear() === year) return true;
    const items = await ensureYearDropdownOpen(signal);
    const target = items.find((el) => extractYearText(el.textContent) === year);
    if (!target) return false;

    const prevSeq = runtime.listSeq;
    target.click();

    // Some BEA builds auto-query on year click; others require clicking「確定」.
    let loaded = await waitForListXhr(prevSeq, 450, signal);
    if (!loaded) {
      const confirmBtn = findFilterConfirmButton();
      if (!confirmBtn) {
        return false;
      }
      confirmBtn.click();
      loaded = await waitForListXhr(prevSeq, LIST_LOAD_TIMEOUT_MS, signal);
    }
    if (!loaded) return false;
    await sleep(380, signal);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Toolbar & UI controller (persists across Vue list re-renders)
  // ---------------------------------------------------------------------------
  let activeTask = null; // 'selected' | 'allYears' | 'latest' | 'allAccounts' | 'allCardsMissing' | null
  let abortController = null;
  let ui = null;
  let lastContextKey = '';
  let uploadedIndex = null;
  let cardsSyncState = 'idle'; // 'idle' | 'syncing' | 'ok' | 'auth' | 'error'
  let cardsInitialSyncDone = false;
  let currentPushStats = null;

  async function deliverPdf(blob, filename) {
    triggerBlobDownload(blob, filename);
    const pushRes = await pushPdfToCardsSite(blob, filename);
    if (pushRes && !pushRes.skipped) {
      if (currentPushStats) {
        if (pushRes.ok) {
          currentPushStats.imported += pushRes.imported || 0;
          currentPushStats.updated += pushRes.updated || 0;
        } else if (pushRes.authRequired) {
          currentPushStats.authRequired = true;
        } else {
          currentPushStats.failed += 1;
        }
      }
      if (pushRes.authRequired) {
        cardsSyncState = 'auth';
        updateCardsButton();
      }
    }
    return formatPushRowStatus(pushRes, filename);
  }

  function updateCardsButton() {
    if (!ui?.btnCards) return;
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (ui.autoPushLabel) {
      ui.autoPushLabel.style.display = siteUrl ? '' : 'none';
      if (ui.autoPushCb) ui.autoPushCb.checked = isAutoPushEnabled();
    }
    ui.btnCards.classList.remove('is-warn');
    if (!siteUrl) {
      ui.btnCards.textContent = '关联账单站';
      ui.btnCards.title = '配置个人账单站地址，自动标出已入库结单并只勾选未上传项';
      return;
    }
    if (cardsSyncState === 'syncing') {
      ui.btnCards.textContent = '同步中…';
      ui.btnCards.title = `正在读取 ${siteUrl}`;
    } else if (cardsSyncState === 'auth') {
      ui.btnCards.textContent = '账单站未登录';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `点击重试同步；如仍未登录将打开 ${siteUrl}（按住 Option/Alt 点击修改地址）`;
    } else if (cardsSyncState === 'error') {
      ui.btnCards.textContent = '账单站重试';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `读取 ${siteUrl} 失败，点击重试（按住 Option/Alt 点击修改地址）`;
    } else {
      const matched = readStatementItems().filter((it) => it.el.dataset.beaDlUploaded === '1').length;
      ui.btnCards.textContent = matched > 0 ? `已入库 ${matched} ↻` : '账单站 ↻';
      ui.btnCards.title = `已关联 ${siteUrl}（点击刷新；按住 Option/Alt 点击修改地址）`;
    }
  }

  async function syncCardsSite({ manual = false, openOnAuth = false } = {}) {
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (!siteUrl) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      updateCardsButton();
      return { ok: false, reason: 'unconfigured' };
    }
    cardsSyncState = 'syncing';
    updateCardsButton();
    const res = await fetchCardsUploadedIndex(siteUrl);
    if (res.ok) {
      uploadedIndex = res.index;
      cardsSyncState = 'ok';
      for (const it of readStatementItems()) {
        delete it.el.dataset.beaDlUploadApplied;
      }
      decorateRows();
      syncUI();
      if (manual && ui && !activeTask) {
        const account = getCurrentAccountInfo();
        const digits = extractLast4Digits(account.prefix);
        const matched = readStatementItems().filter((it) => it.el.dataset.beaDlUploaded === '1').length;
        ui.statusText.className = 'bea-dl-status is-done';
        if (matched > 0) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页命中 ${matched} 份已入库`;
        } else if (digits && res.index.digitsSet.has(digits)) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页暂无已入库结单`;
        } else {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：当前账户不在账单站中`;
        }
      }
      return res;
    }
    if (res.authRequired) {
      uploadedIndex = null;
      cardsSyncState = 'auth';
      updateCardsButton();
      if (openOnAuth) {
        pageWin.open(`${siteUrl}/`, '_blank');
      }
      if (manual && ui && !activeTask) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = openOnAuth
          ? '账单站未登录，已打开登录页，登录后回来再点一次'
          : '账单站未登录，点按钮打开登录页';
      }
      return res;
    }
    uploadedIndex = null;
    cardsSyncState = 'error';
    updateCardsButton();
    if (manual && ui && !activeTask) {
      ui.statusText.className = 'bea-dl-status is-error';
      ui.statusText.textContent = `账单站同步失败：${res.reason || '未知错误'}`;
    }
    return res;
  }

  function promptConfigureCardsSite() {
    const current = gmGet(GM_CARDS_SITE_URL, '');
    const input = pageWin.prompt('输入你的账单站地址（如 https://cards.example.com），留空清除关联：', current);
    if (input === null) return;
    const normalized = normalizeCardsSiteUrl(input);
    if (input.trim() && !normalized) {
      if (ui) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = '网址格式无效';
      }
      return;
    }
    gmSet(GM_CARDS_SITE_URL, normalized);
    if (!normalized) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      for (const it of readStatementItems()) {
        if (it.el.dataset.beaDlUploaded === '1') {
          it.el.dataset.beaDlUploaded = '0';
          delete it.el.dataset.beaDlUploadApplied;
          if (it.checkbox) it.checkbox.checked = true;
          if (it.statusEl?.classList.contains('is-uploaded')) setRowStatus(it.el, '', '');
        }
      }
      updateCardsButton();
      syncUI();
      return;
    }
    syncCardsSite({ manual: true });
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('设置账单站地址', promptConfigureCardsSite);
  }

  function getViewContextKey() {
    const acc = getCurrentAccountInfo().key;
    const tab = getActiveTabLabel();
    const year = getDisplayedYear();
    const items = readStatementItems();
    const sig = `${items.length}:${items[0]?.dateStr || ''}:${items[0]?.docType || ''}`;
    return `${acc}|${tab}|${year}|${sig}`;
  }

  function buildToolbar() {
    injectStyles();
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnSelected = document.createElement('button');
    btnSelected.type = 'button';
    btnSelected.className = 'bea-dl-btn';

    const btnAllYears = document.createElement('button');
    btnAllYears.type = 'button';
    btnAllYears.className = 'bea-dl-link';
    btnAllYears.textContent = '下载全部年份';
    btnAllYears.title = '自动遍历「搜尋和篩選」里的全部可选年份并串行下载';

    const btnLatest = document.createElement('button');
    btnLatest.type = 'button';
    btnLatest.className = 'bea-dl-link';

    const btnAllAccounts = document.createElement('button');
    btnAllAccounts.type = 'button';
    btnAllAccounts.className = 'bea-dl-link';
    btnAllAccounts.textContent = '全部账户最新';
    btnAllAccounts.title = '遍历「賬戶類別/號碼」下拉框里的全部账户/信用卡，各下载最新 1 份结单';

    const btnAllCardsMissing = document.createElement('button');
    btnAllCardsMissing.type = 'button';
    btnAllCardsMissing.className = 'bea-dl-link';
    btnAllCardsMissing.textContent = '全部卡未上传';
    btnAllCardsMissing.title = '自动遍历下拉框中所有信用卡的全部年份，跳过账单站已入库项，一次性下载所有未上传结单';

    const sep = document.createElement('span');
    sep.className = 'bea-dl-sep';

    const btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'bea-dl-link';
    btnAll.textContent = '全选';

    const btnNone = document.createElement('button');
    btnNone.type = 'button';
    btnNone.className = 'bea-dl-link';
    btnNone.textContent = '清空';

    const btnRetry = document.createElement('button');
    btnRetry.type = 'button';
    btnRetry.className = 'bea-dl-link';
    btnRetry.textContent = '仅选失败项';
    btnRetry.style.display = 'none';

    const sep2 = document.createElement('span');
    sep2.className = 'bea-dl-sep';

    const btnCards = document.createElement('button');
    btnCards.type = 'button';
    btnCards.className = 'bea-dl-link';

    const autoPushLabel = document.createElement('label');
    autoPushLabel.className = 'bea-dl-opt';
    autoPushLabel.title = '下载 PDF 的同时自动推送解析入库到关联的个人账单站（复用浏览器登录态）';
    const autoPushCb = document.createElement('input');
    autoPushCb.type = 'checkbox';
    autoPushCb.checked = isAutoPushEnabled();
    autoPushCb.addEventListener('change', () => setAutoPushEnabled(autoPushCb.checked));
    autoPushLabel.append(autoPushCb, document.createTextNode('自动推送'));

    const autoJumpLabel = document.createElement('label');
    autoJumpLabel.className = 'bea-dl-opt';
    autoJumpLabel.title = '每次登录东亚网银后自动跳至电子结单页（单次会话仅自动跳一次）';
    const autoJumpCb = document.createElement('input');
    autoJumpCb.type = 'checkbox';
    autoJumpCb.checked = isAutoJumpEnabled();
    autoJumpCb.addEventListener('change', () => setAutoJumpEnabled(autoJumpCb.checked));
    autoJumpLabel.append(autoJumpCb, document.createTextNode('登录后直达'));

    const statusText = document.createElement('span');
    statusText.className = 'bea-dl-status';

    bar.append(
      btnSelected,
      btnAllYears,
      btnLatest,
      btnAllAccounts,
      btnAllCardsMissing,
      sep,
      btnAll,
      btnNone,
      btnRetry,
      sep2,
      btnCards,
      autoPushLabel,
      autoJumpLabel,
      statusText
    );

    const actionButtons = [
      { key: 'selected', el: btnSelected },
      { key: 'allYears', el: btnAllYears },
      { key: 'latest', el: btnLatest },
      { key: 'allAccounts', el: btnAllAccounts },
      { key: 'allCardsMissing', el: btnAllCardsMissing },
    ];

    ui = {
      bar,
      btnSelected,
      btnAllYears,
      btnLatest,
      btnAllAccounts,
      btnAllCardsMissing,
      btnAll,
      btnNone,
      btnRetry,
      btnCards,
      autoPushLabel,
      autoPushCb,
      autoJumpCb,
      statusText,
      actionButtons,
    };

    btnCards.addEventListener('click', (e) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || e.altKey) {
        promptConfigureCardsSite();
        return;
      }
      if (cardsSyncState === 'auth') {
        syncCardsSite({ manual: true, openOnAuth: true });
        return;
      }
      syncCardsSite({ manual: true });
    });

    btnAll.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.checkbox) it.checkbox.checked = true;
      }
      syncUI();
    });

    btnNone.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.checkbox) it.checkbox.checked = false;
      }
      syncUI();
    });

    btnRetry.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.checkbox) it.checkbox.checked = it.el.dataset.beaDlFailed === '1';
      }
      syncUI();
    });

    btnSelected.addEventListener('click', handleDownloadSelected);
    btnAllYears.addEventListener('click', handleDownloadAllYears);
    btnLatest.addEventListener('click', handleDownloadLatest);
    btnAllAccounts.addEventListener('click', handleDownloadAllAccountsLatest);
    btnAllCardsMissing.addEventListener('click', handleDownloadAllCardsMissing);

    return ui;
  }

  function decorateRows() {
    const account = getCurrentAccountInfo();
    const alloc = createFilenameAllocator();
    const items = readStatementItems();

    for (const it of items) {
      const filename = alloc(account.prefix, it.dateStr, it.docType);
      const itemKey = `${account.prefix}|${it.dateStr}|${it.docType}`;
      const isReusedNode = Boolean(it.el.dataset.beaDlItemKey && it.el.dataset.beaDlItemKey !== itemKey);
      it.el.dataset.beaDlItemKey = itemKey;
      it.el.dataset.beaDlFilename = filename;

      if (!it.checkbox) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.className = 'bea-dl-cb';
        cb.title = filename;
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', syncUI);
        it.el.prepend(cb);
      } else {
        it.checkbox.title = filename;
        if (isReusedNode) it.checkbox.checked = true;
      }

      if (!it.statusEl) {
        const tag = document.createElement('span');
        tag.className = 'bea-dl-tag';
        it.el.append(tag);
      } else if (isReusedNode) {
        setRowStatus(it.el, '', '');
      }

      if (isReusedNode) {
        delete it.el.dataset.beaDlUploadApplied;
        it.el.dataset.beaDlUploaded = '0';
        it.el.dataset.beaDlFailed = '0';
      }

      if (uploadedIndex) {
        const uploaded = isUploadedInIndex(uploadedIndex, account.prefix, it.dateStr, it.docType);
        const wasUploaded = it.el.dataset.beaDlUploaded === '1';
        it.el.dataset.beaDlUploaded = uploaded ? '1' : '0';
        if (uploaded && it.el.dataset.beaDlUploadApplied !== itemKey) {
          it.el.dataset.beaDlUploadApplied = itemKey;
          const cb = it.el.querySelector(':scope > .bea-dl-cb');
          if (cb) cb.checked = false;
          const tag = it.el.querySelector(':scope > .bea-dl-tag');
          if (tag && (!tag.textContent || tag.classList.contains('is-uploaded'))) {
            setRowStatus(it.el, 'uploaded', '已入库', '账单站中已存在');
          }
        } else if (!uploaded && wasUploaded) {
          delete it.el.dataset.beaDlUploadApplied;
          const tag = it.el.querySelector(':scope > .bea-dl-tag');
          if (tag?.classList.contains('is-uploaded')) {
            setRowStatus(it.el, '', '');
            const cb = it.el.querySelector(':scope > .bea-dl-cb');
            if (cb) cb.checked = true;
          }
        }
      }
    }
    updateCardsButton();
  }

  function syncUI() {
    if (!ui) return;
    const running = activeTask !== null;
    const items = readStatementItems();
    const selectedCount = items.filter((it) => it.checkbox?.checked).length;
    const failedCount = items.filter((it) => it.el.dataset.beaDlFailed === '1').length;
    const latestLabel = items.length > 0 ? `下载最新 (${items[0].dateStr})` : '下载最新';

    ui.btnSelected.textContent = activeTask === 'selected' ? '停止' : `批量下载 (${selectedCount})`;
    ui.btnAllYears.textContent = activeTask === 'allYears' ? '停止' : '下载全部年份';
    ui.btnLatest.textContent = activeTask === 'latest' ? '停止' : latestLabel;
    ui.btnAllAccounts.textContent = activeTask === 'allAccounts' ? '停止' : '全部账户最新';
    ui.btnAllCardsMissing.textContent = activeTask === 'allCardsMissing' ? '停止' : '全部卡未上传';

    for (const { key, el } of ui.actionButtons) {
      const isCurrent = activeTask === key;
      el.classList.toggle('is-stop', isCurrent);
      if (running) {
        el.disabled = !isCurrent;
      } else {
        if (key === 'selected') el.disabled = selectedCount === 0;
        else if (key === 'latest') el.disabled = items.length === 0;
        else el.disabled = false;
      }
    }

    ui.btnAll.disabled = running || items.length === 0;
    ui.btnNone.disabled = running || items.length === 0;
    ui.btnRetry.disabled = running;
    if (ui.btnCards) ui.btnCards.disabled = running;
    if (ui.autoPushCb) ui.autoPushCb.disabled = running;
    ui.btnRetry.style.display = failedCount > 0 ? '' : 'none';

    for (const it of items) {
      if (it.checkbox) it.checkbox.disabled = running;
    }
  }

  function mountIfNeeded() {
    syncQuickShortcut();

    if (!isOnNotificationPage()) {
      if (ui && ui.bar.isConnected && !activeTask) {
        ui.bar.remove();
      }
      return;
    }

    const acctSelect = document.querySelector('.acct-select');
    if (!acctSelect) return;

    if (!ui) {
      buildToolbar();
      updateCardsButton();
    }

    if (!cardsInitialSyncDone) {
      cardsInitialSyncDone = true;
      syncCardsSite();
    }

    if (!ui.bar.isConnected) {
      const acctSection = acctSelect.closest('.ph-24') || acctSelect.parentElement;
      if (acctSection && acctSection.parentElement) {
        acctSection.after(ui.bar);
      } else {
        acctSelect.after(ui.bar);
      }
    }

    if (!activeTask) {
      decorateRows();
      const ctxKey = getViewContextKey();
      if (lastContextKey && ctxKey !== lastContextKey && ui.statusText.textContent) {
        ui.statusText.textContent = '';
        ui.statusText.className = 'bea-dl-status';
      }
      lastContextKey = ctxKey;
    }
    syncUI();
  }

  async function runTask(taskKey, executor) {
    if (activeTask === taskKey) {
      abortController?.abort();
      return;
    }
    if (activeTask !== null) return;

    activeTask = taskKey;
    abortController = new AbortController();
    const { signal } = abortController;
    currentPushStats = { imported: 0, updated: 0, failed: 0, authRequired: false };
    ui.statusText.className = 'bea-dl-status';
    syncUI();

    try {
      await executor(signal);
    } finally {
      const pushStats = currentPushStats;
      currentPushStats = null;
      if (ui?.statusText?.textContent && pushStats) {
        ui.statusText.textContent = appendPushSummary(ui.statusText.textContent, pushStats);
      }
      activeTask = null;
      abortController = null;
      decorateRows();
      lastContextKey = getViewContextKey();
      syncUI();
      if (pushStats && (pushStats.imported > 0 || pushStats.updated > 0)) {
        void syncCardsSite();
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Task 1: Batch download checked items on current list
  // ---------------------------------------------------------------------------
  function handleDownloadSelected() {
    const queue = readStatementItems().filter((it) => it.checkbox?.checked);
    if (activeTask === null && queue.length === 0) return;

    runTask('selected', async (signal) => {
      const account = getCurrentAccountInfo();
      const alloc = createFilenameAllocator();
      let doneCount = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';

      for (let i = 0; i < queue.length; i++) {
        if (signal.aborted) break;
        const item = queue[i];
        const filename = item.el.dataset.beaDlFilename || alloc(account.prefix, item.dateStr, item.docType);
        item.el.dataset.beaDlFailed = '0';
        setRowStatus(item.el, 'loading', '下载中…');
        ui.statusText.textContent = `${i + 1}/${queue.length} · ${item.dateStr}`;

        try {
          const blob = await capturePdfByClick(item.el, signal);
          const stInfo = await deliverPdf(blob, filename);
          doneCount++;
          consecutiveErrors = 0;
          if (item.checkbox) item.checkbox.checked = false;
          setRowStatus(item.el, stInfo.state, stInfo.text, stInfo.title);
        } catch (err) {
          if (err.name === 'AbortError') {
            setRowStatus(item.el, '', '');
            break;
          }
          failCount++;
          consecutiveErrors++;
          item.el.dataset.beaDlFailed = '1';
          const reason = err?.message || '下载失败';
          setRowStatus(item.el, 'err', `失败：${reason}`, reason);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
            break;
          }
        }

        if (i < queue.length - 1 && !signal.aborted) {
          try {
            await sleep(DOWNLOAD_DELAY_MS, signal);
          } catch (err) {
            if (err.name === 'AbortError') break;
          }
        }
      }

      if (stoppedEarlyReason) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'bea-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount}/${queue.length}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `完成 ${doneCount}/${queue.length}，失败 ${failCount}`;
      } else {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `全部完成 ${doneCount}/${queue.length}`;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Task 2: Download all statements across all available years in filter panel
  // ---------------------------------------------------------------------------
  function handleDownloadAllYears() {
    runTask('allYears', async (signal) => {
      const account = getCurrentAccountInfo();
      const origYear = getDisplayedYear();
      const alloc = createFilenameAllocator();
      let doneCount = 0;
      let skipUploaded = 0;
      let failCount = 0;
      let consecutiveErrors = 0;
      let consecutiveEmptyYears = 0;
      let hasFoundAnyData = false;
      const yearsWithData = [];
      let stoppedEarlyReason = '';
      let openedFilterByUs = false;

      try {
        ui.statusText.textContent = '读取可选年份…';
        const { openedByUs } = await ensureFilterPanelOpen(signal);
        openedFilterByUs = openedByUs;

        const yearItems = await ensureYearDropdownOpen(signal);
        const years = [...new Set(yearItems.map((el) => extractYearText(el.textContent)).filter(Boolean))]
          .sort((a, b) => Number(b) - Number(a));
        if (years.length === 0) {
          throw new Error('未在「搜尋和篩選」中找到年份选项');
        }

        for (const year of years) {
          if (signal.aborted || stoppedEarlyReason) break;
          if (getDisplayedYear() !== year) {
            ui.statusText.textContent = `切换到 ${year} 年…`;
            const ok = await selectYearAndWait(year, signal);
            if (!ok) {
              stoppedEarlyReason = `切换到 ${year} 年未生效，已停止`;
              break;
            }
            decorateRows();
          }

          const items = readStatementItems();
          if (items.length === 0) {
            consecutiveEmptyYears++;
            if (hasFoundAnyData && consecutiveEmptyYears >= 2) {
              break;
            }
            continue;
          }

          // Guard against re-downloading stale rows if the bank list did not switch to target year.
          if (!listMatchesYear(items, year)) {
            stoppedEarlyReason = `${year} 年列表未刷新，已停止避免重复下载`;
            break;
          }

          hasFoundAnyData = true;
          consecutiveEmptyYears = 0;
          yearsWithData.push(year);

          for (let i = 0; i < items.length; i++) {
            if (signal.aborted) break;
            const item = items[i];
            if (uploadedIndex && isUploadedInIndex(uploadedIndex, account.prefix, item.dateStr, item.docType)) {
              skipUploaded++;
              if (item.checkbox) item.checkbox.checked = false;
              setRowStatus(item.el, 'uploaded', '已入库', '账单站中已存在');
              continue;
            }
            const filename = alloc(account.prefix, item.dateStr, item.docType);
            setRowStatus(item.el, 'loading', '下载中…');
            ui.statusText.textContent = `${year} 年 · ${i + 1}/${items.length} · ${item.dateStr}`;

            try {
              const blob = await capturePdfByClick(item.el, signal);
              const stInfo = await deliverPdf(blob, filename);
              doneCount++;
              consecutiveErrors = 0;
              if (item.checkbox) item.checkbox.checked = false;
              setRowStatus(item.el, stInfo.state, stInfo.text, stInfo.title);
            } catch (err) {
              if (err.name === 'AbortError') {
                setRowStatus(item.el, '', '');
                break;
              }
              failCount++;
              consecutiveErrors++;
              const reason = err?.message || '下载失败';
              setRowStatus(item.el, 'err', `失败：${reason}`, reason);
              if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                break;
              }
            }

            if (!signal.aborted) {
              try {
                await sleep(DOWNLOAD_DELAY_MS, signal);
              } catch (err) {
                if (err.name === 'AbortError') break;
              }
            }
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          stoppedEarlyReason = err?.message || '跨年下载失败';
        }
      } finally {
        if (origYear && getDisplayedYear() !== origYear) {
          try {
            await selectYearAndWait(origYear);
          } catch (_) {
            // Best-effort restore.
          }
        }
        if (openedFilterByUs) {
          try {
            const toggle = findFilterToggle();
            if (toggle && findYearDropdownBox()) toggle.click();
          } catch (_) {
            // Best-effort close.
          }
        }
      }

      const yearsLabel = formatYearsSummary(yearsWithData);
      const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
      if (stoppedEarlyReason) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${skipTag}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'bea-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount} 份${skipTag}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${yearsLabel}：完成 ${doneCount} 份，失败 ${failCount}${skipTag}`;
      } else if (doneCount === 0 && skipUploaded > 0) {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `无需下载（${yearsLabel} 共 ${skipUploaded} 份均已入库）`;
      } else {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `全部完成 ${doneCount} 份（${yearsLabel}${skipTag}）`;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Task 3 (Feature A): Download latest 1 statement of current account
  // ---------------------------------------------------------------------------
  function handleDownloadLatest() {
    const items = readStatementItems();
    if (activeTask === null && items.length === 0) return;

    runTask('latest', async (signal) => {
      const latest = readStatementItems()[0];
      if (!latest) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = '当前列表暂无结单';
        return;
      }

      const account = getCurrentAccountInfo();
      const filename = latest.el.dataset.beaDlFilename
        || createFilenameAllocator()(account.prefix, latest.dateStr, latest.docType);
      latest.el.dataset.beaDlFailed = '0';
      setRowStatus(latest.el, 'loading', '下载中…');
      ui.statusText.textContent = `下载最新 ${latest.dateStr}…`;

      try {
        const blob = await capturePdfByClick(latest.el, signal);
        const stInfo = await deliverPdf(blob, filename);
        setRowStatus(latest.el, stInfo.state, stInfo.text, stInfo.title);
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `已保存最新 ${latest.dateStr}`;
      } catch (err) {
        if (err.name === 'AbortError') {
          setRowStatus(latest.el, '', '');
          ui.statusText.textContent = '已停止';
        } else {
          const reason = err?.message || '下载失败';
          latest.el.dataset.beaDlFailed = '1';
          setRowStatus(latest.el, 'err', `失败：${reason}`, reason);
          ui.statusText.className = 'bea-dl-status is-error';
          ui.statusText.textContent = `下载最新失败：${reason}`;
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Task 4 (Feature B): Download latest 1 statement for every account in dropdown
  // ---------------------------------------------------------------------------
  function handleDownloadAllAccountsLatest() {
    runTask('allAccounts', async (signal) => {
      const origAccount = getCurrentAccountInfo();
      const alloc = createFilenameAllocator();
      let doneCount = 0;
      let skipCount = 0;
      let skipUploaded = 0;
      let failCount = 0;
      let totalAccounts = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';

      try {
        ui.statusText.textContent = '读取账户列表…';
        const rawItems = await ensureAccountDropdownOpen(signal);
        const accounts = [];
        const seen = new Set();
        for (const el of rawItems) {
          const info = extractAccountItemInfo(el);
          if (!info.key || seen.has(info.key)) continue;
          seen.add(info.key);
          accounts.push(info);
        }
        await closeAccountDropdown(signal);

        if (accounts.length === 0) {
          throw new Error('未读取到账户下拉选项');
        }
        totalAccounts = accounts.length;

        // Order current account first to avoid an unnecessary initial switch.
        const ordered = [...accounts];
        const curIdx = ordered.findIndex((a) => isSameAccount(a, origAccount));
        if (curIdx > 0) {
          const [cur] = ordered.splice(curIdx, 1);
          ordered.unshift(cur);
        }

        for (let i = 0; i < ordered.length; i++) {
          if (signal.aborted) break;
          const acc = ordered[i];
          const shortName = acc.name.length > 18 ? `${acc.name.slice(0, 18)}…` : acc.name;
          ui.statusText.textContent = `全部账户 ${i + 1}/${ordered.length} · ${shortName}`;

          try {
            if (!isSameAccount(getCurrentAccountInfo(), acc)) {
              const switched = await switchAccountTo(acc, signal);
              if (!switched) {
                skipCount++;
                continue;
              }
              decorateRows();
            }

            const list = readStatementItems();
            if (list.length === 0) {
              skipCount++;
              continue;
            }

            const latest = list[0];
            if (uploadedIndex && isUploadedInIndex(uploadedIndex, acc.prefix, latest.dateStr, latest.docType)) {
              skipUploaded++;
              setRowStatus(latest.el, 'uploaded', '已入库', '账单站中已存在');
              continue;
            }
            const filename = alloc(acc.prefix, latest.dateStr, latest.docType);
            setRowStatus(latest.el, 'loading', '下载中…');
            const blob = await capturePdfByClick(latest.el, signal);
            const stInfo = await deliverPdf(blob, filename);
            setRowStatus(latest.el, stInfo.state, stInfo.text, stInfo.title);
            doneCount++;
            consecutiveErrors = 0;
          } catch (err) {
            if (err.name === 'AbortError') break;
            failCount++;
            consecutiveErrors++;
            const reason = err?.message || '下载失败';
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
              stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
              break;
            }
          }

          if (i < ordered.length - 1 && !signal.aborted) {
            try {
              await sleep(DOWNLOAD_DELAY_MS, signal);
            } catch (err) {
              if (err.name === 'AbortError') break;
            }
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          stoppedEarlyReason = err?.message || '遍历账户失败';
        }
      } finally {
        if (origAccount.key && !isSameAccount(getCurrentAccountInfo(), origAccount)) {
          try {
            await switchAccountTo(origAccount);
          } catch (_) {
            // Best-effort restore.
          }
        }
      }

      const extra = [
        skipUploaded > 0 ? `已入库跳过 ${skipUploaded}` : '',
        skipCount > 0 ? `无结单跳过 ${skipCount}` : '',
      ].filter(Boolean).join('，');
      const skipSuffix = extra ? `（${extra}）` : '';
      if (stoppedEarlyReason) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'bea-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount}/${totalAccounts}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `完成 ${doneCount}/${totalAccounts}，失败 ${failCount}${skipSuffix}`;
      } else if (doneCount === 0 && skipUploaded > 0) {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `无需下载（${skipUploaded} 个账户最新均已入库）`;
      } else {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `全部账户最新完成 ${doneCount}/${totalAccounts}${skipSuffix}`;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Task 5: Download ALL un-uploaded statements across ALL credit cards & years
  // ---------------------------------------------------------------------------
  function handleDownloadAllCardsMissing() {
    runTask('allCardsMissing', async (signal) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = '请先点「关联账单站」配置地址，再下载全部卡未上传';
        return;
      }

      const activeTab = getActiveTabLabel();
      if (/通知[書书]|advice/i.test(activeTab)) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = '当前在「電子通知書」标签，请先切到「電子結單」';
        return;
      }

      ui.statusText.textContent = '同步账单站状态…';
      const syncRes = await syncCardsSite();
      if (!syncRes?.ok || !uploadedIndex) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = syncRes?.authRequired
          ? '账单站未登录，请先点「账单站未登录」完成登录'
          : `无法读取账单站（${syncRes?.reason || '连接失败'}）`;
        return;
      }

      const origAccount = getCurrentAccountInfo();
      const origYear = getDisplayedYear();
      const alloc = createFilenameAllocator();
      let doneCount = 0;
      let skipUploaded = 0;
      let failCount = 0;
      let cardCount = 0;
      let consecutiveErrors = 0;
      let stoppedEarlyReason = '';
      let openedFilterByUs = false;

      try {
        ui.statusText.textContent = '读取全部信用卡列表…';
        const rawItems = await ensureAccountDropdownOpen(signal);
        const accounts = [];
        const seen = new Set();
        for (const el of rawItems) {
          const info = extractAccountItemInfo(el);
          if (!info.key || seen.has(info.key)) continue;
          seen.add(info.key);
          accounts.push(info);
        }
        await closeAccountDropdown(signal);

        const cardAccounts = accounts.filter((a) => isCreditCardAccount(a, uploadedIndex));
        if (cardAccounts.length === 0) {
          throw new Error('未在账户列表中识别到信用卡');
        }
        cardCount = cardAccounts.length;

        const ordered = [...cardAccounts];
        const curIdx = ordered.findIndex((a) => isSameAccount(a, origAccount));
        if (curIdx > 0) {
          const [cur] = ordered.splice(curIdx, 1);
          ordered.unshift(cur);
        }

        for (let ci = 0; ci < ordered.length; ci++) {
          if (signal.aborted || stoppedEarlyReason) break;
          const acc = ordered[ci];
          const digits = extractLast4Digits(acc.number || acc.prefix);
          const shortCard = digits
            ? `${acc.name.slice(0, 12)} *${digits}`
            : (acc.name.length > 16 ? `${acc.name.slice(0, 16)}…` : acc.name);

          if (!isSameAccount(getCurrentAccountInfo(), acc)) {
            ui.statusText.textContent = `切换卡片 ${ci + 1}/${ordered.length} · ${shortCard}`;
            const switched = await switchAccountTo(acc, signal);
            if (!switched) continue;
            decorateRows();
          }

          const { openedByUs } = await ensureFilterPanelOpen(signal);
          if (openedByUs) openedFilterByUs = true;

          const yearItems = await ensureYearDropdownOpen(signal);
          const years = [...new Set(yearItems.map((el) => extractYearText(el.textContent)).filter(Boolean))]
            .sort((a, b) => Number(b) - Number(a));
          const yearsToScan = years.length > 0 ? years : [getDisplayedYear() || ''];

          let hasFoundCardData = false;
          let consecutiveEmptyYears = 0;

          for (const year of yearsToScan) {
            if (signal.aborted || stoppedEarlyReason) break;
            if (year && getDisplayedYear() !== year) {
              ui.statusText.textContent = `${shortCard} · 切换到 ${year} 年…`;
              const ok = await selectYearAndWait(year, signal);
              if (!ok) break;
              decorateRows();
            }

            const items = readStatementItems();
            if (items.length === 0) {
              consecutiveEmptyYears++;
              if ((hasFoundCardData && consecutiveEmptyYears >= 2) || (!hasFoundCardData && consecutiveEmptyYears >= 3)) {
                break;
              }
              continue;
            }

            if (year && !listMatchesYear(items, year)) {
              break;
            }

            hasFoundCardData = true;
            consecutiveEmptyYears = 0;

            for (let i = 0; i < items.length; i++) {
              if (signal.aborted || stoppedEarlyReason) break;
              const item = items[i];
              if (!isStatementDocType(item.docType)) continue;
              if (isUploadedInIndex(uploadedIndex, acc.prefix, item.dateStr, item.docType)) {
                skipUploaded++;
                if (item.checkbox) item.checkbox.checked = false;
                setRowStatus(item.el, 'uploaded', '已入库', '账单站中已存在');
                continue;
              }

              const filename = alloc(acc.prefix, item.dateStr, item.docType);
              setRowStatus(item.el, 'loading', '下载中…');
              ui.statusText.textContent = `卡 ${ci + 1}/${ordered.length} (${shortCard}) · ${year || ''} · ${item.dateStr}`;

              try {
                const blob = await capturePdfByClick(item.el, signal);
                const stInfo = await deliverPdf(blob, filename);
                doneCount++;
                consecutiveErrors = 0;
                if (item.checkbox) item.checkbox.checked = false;
                setRowStatus(item.el, stInfo.state, stInfo.text, stInfo.title);
              } catch (err) {
                if (err.name === 'AbortError') {
                  setRowStatus(item.el, '', '');
                  break;
                }
                failCount++;
                consecutiveErrors++;
                const reason = err?.message || '下载失败';
                setRowStatus(item.el, 'err', `失败：${reason}`, reason);
                if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                  stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
                  break;
                }
              }

              if (!signal.aborted) {
                try {
                  await sleep(DOWNLOAD_DELAY_MS, signal);
                } catch (err) {
                  if (err.name === 'AbortError') break;
                }
              }
            }
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          stoppedEarlyReason = err?.message || '全卡扫描失败';
        }
      } finally {
        if (origAccount.key && !isSameAccount(getCurrentAccountInfo(), origAccount)) {
          try {
            await switchAccountTo(origAccount);
          } catch (_) {}
        }
        if (origYear && getDisplayedYear() !== origYear) {
          try {
            await selectYearAndWait(origYear);
          } catch (_) {}
        }
        if (openedFilterByUs) {
          try {
            const toggle = findFilterToggle();
            if (toggle && findYearDropdownBox()) toggle.click();
          } catch (_) {}
        }
      }

      const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
      if (stoppedEarlyReason) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount} 份${skipTag}）`;
      } else if (signal.aborted) {
        ui.statusText.className = 'bea-dl-status';
        ui.statusText.textContent = `已停止（已保存 ${doneCount} 份${skipTag}）`;
      } else if (failCount > 0) {
        ui.statusText.className = 'bea-dl-status is-error';
        ui.statusText.textContent = `${cardCount} 张卡：下载 ${doneCount} 份，失败 ${failCount}${skipTag}`;
      } else if (doneCount === 0 && skipUploaded > 0) {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `无需下载（${cardCount} 张卡共 ${skipUploaded} 份均已入库）`;
      } else {
        ui.statusText.className = 'bea-dl-status is-done';
        ui.statusText.textContent = `全卡完成：${cardCount} 张卡共下 ${doneCount} 份${skipTag}`;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SPA lifecycle bootstrap
  // ---------------------------------------------------------------------------
  installRuntimeHooks();
  installLoginAutofillHelpers();

  let mountTimer = null;
  function scheduleMount() {
    enhanceLoginInputs();
    clearTimeout(mountTimer);
    mountTimer = setTimeout(mountIfNeeded, 150);
  }

  function startObserver() {
    const root = document.documentElement || document.body;
    if (!root) {
      document.addEventListener('DOMContentLoaded', startObserver, { once: true });
      return;
    }
    const observer = new MutationObserver(() => {
      enhanceLoginInputs();
      clearTimeout(mountTimer);
      mountTimer = setTimeout(mountIfNeeded, 150);
    });
    observer.observe(root, { childList: true, subtree: true });
    scheduleMount();
  }

  pageWin.addEventListener('hashchange', scheduleMount);
  startObserver();
})();
