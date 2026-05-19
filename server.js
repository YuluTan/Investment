import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import * as cheerio from "cheerio";
import { createAIClient } from "./openai.js";
import { buildHoldingsWorkbook } from "./excelWorkbook.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;
/** Render 等云平台：使用精简的行情补全策略（保留行业/PE/总市值，减少重复请求） */
const CLOUD_FAST =
  process.env.RENDER === "true" || process.env.FAST_HOLDINGS === "1";
const META_CONCURRENCY = CLOUD_FAST ? 6 : 20;
const EASTMONEY_UT = "fa5fd4f3c0dca986f3bf6b5d7919a0a2";

app.use(express.json());

app.get("/api/warm", (_req, res) => {
  res.json({ ok: true });
});

app.use(express.static(path.join(__dirname, "public")));

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

function parseNum(text) {
  if (text == null) return null;
  const s = String(text).replace(/,/g, "").replace(/%/g, "").trim();
  if (s === "" || s === "---") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function extractHtmlFromApidata(body) {
  const start = body.indexOf('content:"');
  const end = body.indexOf('",arryear:');
  if (start === -1 || end === -1 || end <= start) return null;
  return body.slice(start + 9, end);
}

function parseReportDateFromH4($, h4) {
  const t = $(h4).find("font.px12").first().text().trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = $(h4).text().match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : "";
}

/**
 * 解析单张持仓表 tbody。
 * 说明：天天基金 `jjcc` 接口若带 `quarter=`，同一 `year` 下无论 quarter 取何值，返回的往往是同一份年报 HTML，
 * 标题会固定成「N年4季度」。正确做法是按「年」请求，且不要传 quarter（与 AkShare `fund_portfolio_hold_em` 一致），
 * 一次响应里通过多个 `h4.t` 分段包含该年 Q1-Q4。
 */
function parseGpdmListFromTable($, table) {
  const gpdmDiv = table.nextAll("[id=gpdmList]").first();
  if (!gpdmDiv.length) return [];
  const text = gpdmDiv.text().trim();
  if (!text) return [];
  return text.split(",").map((s) => s.trim()).filter(Boolean);
}

function extractEastSecidFromHref(href) {
  if (!href) return null;
  const m =
    href.match(/unify\/r\/(\d+\.\d+)/i) || href.match(/\/r\/(\d+\.\d+)/i);
  return m ? m[1] : null;
}

function extractEastSecidFromHoldingsRow($, tds) {
  for (let i = 1; i <= 2; i++) {
    if (!tds[i]) continue;
    const anchors = $(tds[i]).find("a[href]");
    for (let j = 0; j < anchors.length; j++) {
      const href = $(anchors[j]).attr("href") || "";
      if (href.includes("quote.eastmoney") || href.includes("unify")) {
        const secid = extractEastSecidFromHref(href);
        if (secid) return secid;
      }
    }
  }
  return null;
}

function parseTableRows($, table, col, secidList = null) {
  const rows = [];
  let rowIndex = 0;
  table.find("tbody tr").each((_, tr) => {
    const tds = $(tr).find("td");
    if (tds.length < 5) return;
    const seq = $(tds[0]).text().replace(/\*/g, "").trim();
    if (!/^\d+$/.test(seq)) return;
    const stockCode = $(tds[1]).text().trim();
    const stockName = $(tds[2]).text().trim();
    let eastSecid =
      secidList && secidList[rowIndex]
        ? secidList[rowIndex]
        : extractEastSecidFromHoldingsRow($, tds);
    rowIndex += 1;
    let pct;
    let shares;
    let mv;
    if (col) {
      pct = parseNum($(tds[col.pctNav]).text());
      shares = parseNum($(tds[col.shares]).text());
      mv = parseNum($(tds[col.mv]).text());
    } else if (tds.length >= 9) {
      pct = parseNum($(tds[6]).text());
      shares = parseNum($(tds[7]).text());
      mv = parseNum($(tds[8]).text());
    } else {
      pct = parseNum($(tds[4]).text());
      shares = parseNum($(tds[5]).text());
      mv = parseNum($(tds[6]).text());
    }
    rows.push({
      seq: Number(seq),
      stockCode,
      eastSecid,
      stockName,
      pctNav: pct,
      sharesWan: shares,
      mvWan: mv,
    });
  });
  return rows;
}

function parseAllQuartersFromYearPage(html) {
  const $ = cheerio.load(html, { decodeEntities: false });
  const sections = [];
  $("h4.t").each((_, h4) => {
    const titleText = $(h4).text();
    const m = titleText.match(/(\d{4})年(\d)季度/);
    if (!m) return;
    const year = Number(m[1]);
    const quarter = Number(m[2]);
    const periodLabel = `${m[1]}年Q${m[2]}`;
    const fundNameMatch = $(h4).find("a[href*='fund.eastmoney.com']").first().attr("title");
    const fundName = fundNameMatch || "";
    const table = $(h4).nextAll("table").first();
    if (!table.length) return;
    const reportDate = parseReportDateFromH4($, h4);
    const col = columnIndexFromHeaders($, table);
    const secidList = parseGpdmListFromTable($, table);
    const rows = parseTableRows($, table, col, secidList);
    const totalMvWan = rows.reduce((s, r) => s + (r.mvWan ?? 0), 0);
    sections.push({
      year,
      quarter,
      periodLabel,
      reportDate,
      fundName,
      rows,
      totalMvWan: Number(totalMvWan.toFixed(2)),
    });
  });
  return sections;
}

async function fetchYearJjccRaw(code, year) {
  const url = `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${encodeURIComponent(
    code
  )}&topline=500&year=${year}&month=`;
  const res = await fetchWithTimeout(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`EastMoney HTTP ${res.status}`);
  return res.text();
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithTimeout(url, options = {}, ms = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function columnIndexFromHeaders($, table) {
  const headers = [];
  table.find("thead th").each((_, th) => {
    const t = $(th).text().replace(/\s+/g, "");
    headers.push(t);
  });
  const idx = (name) => {
    const i = headers.findIndex((h) => h.includes(name));
    return i;
  };
  const nav = idx("占净值");
  const shares = idx("持股数");
  const mv = idx("持仓市值");
  if (nav >= 0 && shares >= 0 && mv >= 0) {
    return { pctNav: nav, shares: shares, mv };
  }
  return null;
}

async function collectQuarterHoldings(code, maxQuarters = 15, onProgress = null) {
  const out = [];
  let fundName = "";
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const skipCurrentYear = month <= 3;
  for (let y = year; y >= 2000 && out.length < maxQuarters; y--) {
    if (skipCurrentYear && y === year) continue;
    if (onProgress) onProgress(`正在获取 ${y} 年数据…`);
    try {
      const body = await fetchYearJjccRaw(code, y);
      await sleep(CLOUD_FAST ? 80 : 200);
      const html = extractHtmlFromApidata(body);
      if (!html || html.length < 50) continue;
      const sections = parseAllQuartersFromYearPage(html);
      for (const sec of sections) {
        if (out.length >= maxQuarters) break;
        if (!sec.rows.length) continue;
        if (!fundName && sec.fundName) fundName = sec.fundName;
        out.push({
          year: sec.year,
          quarter: sec.quarter,
          periodLabel: sec.periodLabel,
          reportDate: sec.reportDate || "",
          rows: sec.rows,
          totalMvWan: sec.totalMvWan,
        });
      }
    } catch (err) {
      if (y === year || CLOUD_FAST) continue;
      throw err;
    }
  }
  return { fundName, quarters: out };
}

/** 透视表：列从左到右为「最新季 → 最旧季」，单元格环比为相对右侧相邻列（上一披露季度）。 */
function buildPivot(quarters) {
  const periods = quarters.map((q) => ({
    key: `${q.year}-Q${q.quarter}`,
    periodLabel: q.periodLabel,
    reportDate: q.reportDate || "",
    totalMvWan: q.totalMvWan,
  }));
  const n = periods.length;
  const byStock = new Map();

  for (const q of quarters) {
    const pk = `${q.year}-Q${q.quarter}`;
    for (const r of q.rows) {
      const sk = `${r.stockCode}|${r.stockName}`;
      if (!byStock.has(sk)) {
        byStock.set(sk, {
          stockCode: r.stockCode,
          stockName: r.stockName,
          eastSecid: r.eastSecid || null,
          byPeriod: new Map(),
        });
      } else if (r.eastSecid && !byStock.get(sk).eastSecid) {
        byStock.get(sk).eastSecid = r.eastSecid;
      }
      byStock.get(sk).byPeriod.set(pk, {
        sharesWan: r.sharesWan,
        mvWan: r.mvWan,
        pctNav: r.pctNav,
      });
    }
  }

  const stocks = [];
  for (const [, v] of byStock) {
    const cells = [];
    for (let i = 0; i < n; i++) {
      const pk = periods[i].key;
      const raw = v.byPeriod.get(pk);
      cells.push(raw ? { ...raw } : null);
    }
    stocks.push({
      stockCode: v.stockCode,
      stockName: v.stockName,
      eastSecid: v.eastSecid || null,
      industry: "",
      pe: null,
      totalMktCapYi: null,
      cells,
    });
  }

  for (const row of stocks) {
    for (let i = 0; i < n; i++) {
      const cur = row.cells[i];
      if (!cur) continue;
      const older = i + 1 < n ? row.cells[i + 1] : null;
      const isOldestCol = i === n - 1;
      cur.shareChange = comparePivotCell(cur, older, isOldestCol);
      cur.shareDeltaWan = computeShareDeltaWan(cur, older, isOldestCol);
    }
  }

  stocks.sort((a, b) => {
    const mvA = a.cells[0]?.mvWan ?? 0;
    const mvB = b.cells[0]?.mvWan ?? 0;
    if (mvB !== mvA) return mvB - mvA;
    return a.stockCode.localeCompare(b.stockCode, "zh-CN");
  });

  return { periods, stocks };
}

function comparePivotCell(cur, older, isOldestColumn) {
  if (!cur) return null;
  if (isOldestColumn) return "base";
  if (older == null) return "new";
  const a = cur.sharesWan;
  const b = older.sharesWan;
  if (a == null && b == null) return "same";
  if (a == null || b == null) return "new";
  if (a > b) return "up";
  if (a < b) return "down";
  return "same";
}

/** 较上季持股变动（万股）：新进按从 0 到本期计为 +本期股数；最旧披露期无对比则为空。 */
function computeShareDeltaWan(cur, older, isOldestColumn) {
  if (!cur || cur.sharesWan == null) return null;
  if (isOldestColumn) return null;
  const a = cur.sharesWan;
  if (older == null || older.sharesWan == null) return roundSharesDelta(a);
  const b = older.sharesWan;
  if (b == null) return roundSharesDelta(a);
  return roundSharesDelta(a - b);
}

function roundSharesDelta(x) {
  if (x == null || Number.isNaN(x)) return null;
  return Math.round(x * 10000) / 10000;
}

function stockCodeToSecid(raw) {
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  if (s.length <= 5) {
    return `116.${s.padStart(5, "0")}`;
  }
  const c = s.padStart(6, "0").slice(-6);
  if (c.startsWith("688")) return `1.${c}`;
  const first = c[0];
  if (first === "6" || first === "5") return `1.${c}`;
  if (first === "0" || first === "3") return `0.${c}`;
  return `1.${c}`;
}

const FETCH_OPTIONS = {
  headers: {
    "User-Agent": UA,
    Referer: "https://quote.eastmoney.com/",
  },
};

/**
 * push2 与 push2his 都请求并合并：push2his 上 f127 常为数字板块代码，行业名称以 push2 文本为准；
 * 休市时 push2 上 PE/总市值 可能为 0，用 push2his 的非零字段补齐。
 */
const EASTMONEY_STOCK_GET_HOSTS = [
  "https://push2.eastmoney.com",
  "https://push2his.eastmoney.com",
];

const STOCK_GET_FIELDS = "f127,f116,f117,f162,f115,f163,f164,f114";

function isPlausibleIndustryName(v) {
  if (v == null || v === "" || v === "-") return false;
  if (typeof v === "number" && Number.isFinite(v)) return false;
  const s = String(v).trim();
  if (s === "" || s === "-") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return false;
  return true;
}

function mergeEastmoneyStockRows(parts) {
  if (!parts.length) return null;
  const out = { ...parts[0] };
  for (let i = 1; i < parts.length; i++) {
    const r = parts[i];
    for (const k of Object.keys(r)) {
      const rv = r[k];
      if (rv == null || rv === "" || rv === "-") continue;
      const ov = out[k];
      if (k === "f127") {
        if (isPlausibleIndustryName(rv) && !isPlausibleIndustryName(ov)) out.f127 = rv;
        continue;
      }
      if (typeof rv === "number" && typeof ov === "number") {
        if (ov === 0 && rv !== 0) out[k] = rv;
        continue;
      }
      if (ov == null || ov === "" || ov === "-" || ov === 0) out[k] = rv;
    }
  }
  return out;
}

async function eastmoneyStockGetData(secid, fltt = 2) {
  const q = `invt=2&fltt=${fltt}&secid=${encodeURIComponent(secid)}&fields=${STOCK_GET_FIELDS}&ut=${EASTMONEY_UT}`;
  const timeoutMs = CLOUD_FAST ? 18000 : 15000;
  const maxAttempts = CLOUD_FAST ? 2 : 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const parts = (
      await Promise.all(
        EASTMONEY_STOCK_GET_HOSTS.map(async (host) => {
          try {
            const res = await fetchWithTimeout(
              `${host}/api/qt/stock/get?${q}`,
              FETCH_OPTIONS,
              timeoutMs
            );
            if (!res.ok) return null;
            const j = await res.json();
            return j.rc === 0 && j.data ? j.data : null;
          } catch {
            return null;
          }
        })
      )
    ).filter(Boolean);
    if (parts.length) return mergeEastmoneyStockRows(parts);
    if (attempt < maxAttempts - 1) await sleep(150 * (attempt + 1));
  }
  return null;
}

function metaFromEastmoneyData(d, fltt = 2) {
  if (!d) return { industry: "", pe: null, totalMktCapYi: null };
  return {
    industry: parseIndustryFromEastmoneyData(d),
    pe: parsePeFromEastmoneyData(d, fltt),
    totalMktCapYi: parseTotalMktCapYi(d),
  };
}

function mergeMeta(a, b) {
  return {
    industry: a.industry || b.industry,
    pe: a.pe ?? b.pe,
    totalMktCapYi: a.totalMktCapYi ?? b.totalMktCapYi,
  };
}

async function fetchMetaForSecid(secid) {
  let best = { industry: "", pe: null, totalMktCapYi: null };
  for (const fltt of [2, 1]) {
    const d = await eastmoneyStockGetData(secid, fltt);
    best = mergeMeta(best, metaFromEastmoneyData(d, fltt));
    if (best.pe != null && best.totalMktCapYi != null && best.industry) return best;
  }
  return best;
}

async function fetchMetaForSecidWithConcept(secid) {
  let best = await fetchMetaForSecid(secid);
  if (best.pe != null && best.totalMktCapYi != null && best.industry) return best;
  const concept = await fetchStockMetaFromConcept(secid);
  if (concept) {
    best = mergeMeta(best, {
      industry: concept.industry || "",
      pe: concept.pe ?? null,
      totalMktCapYi: best.totalMktCapYi,
    });
  }
  return best;
}


function parseIndustryFromEastmoneyData(d) {
  if (!d) return "";
  const v = d.f127;
  if (!isPlausibleIndustryName(v)) return "";
  return String(v).trim();
}

function parsePeFromEastmoneyData(d, fltt = 2) {
  if (!d) return null;
  const keys = ["f162", "f163", "f164", "f115", "f114"];
  for (const key of keys) {
    let v = d[key];
    if (v === "-" || v == null || v === "") continue;
    const n = Number(v);
    if (!Number.isFinite(n)) continue;
    let x = n;
    if (fltt === 1) x = x / 100;
    else if (Math.abs(x) > 10000) x = x / 100;
    if (x !== 0) return Math.round(x * 100) / 100;
  }
  return null;
}

/** 总市值（元）→ 亿元；无 f116 时用 f117（流通市值，同口径元） */
function parseTotalMktCapYi(d) {
  if (!d) return null;
  for (const key of ["f116", "f117"]) {
    const raw = d[key];
    if (raw == null || raw === "-" || raw === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.round((n / 1e8) * 100) / 100;
  }
  return null;
}

async function fetchStockMetaFromPush2(secid) {
  const d = await eastmoneyStockGetData(secid);
  if (!d) return null;
  return {
    industry: parseIndustryFromEastmoneyData(d),
    pe: parsePeFromEastmoneyData(d),
    totalMktCapYi: parseTotalMktCapYi(d),
  };
}

function parsePeFromConceptHtml(html) {
  const m = html.match(/PE\s*\(\s*动\s*\)\s*:?\s*<\/td>\s*<td[^>]*class="value"[^>]*>([^<]+)</);
  if (!m) return null;
  const s = String(m[1]).trim();
  if (s === "" || s === "-" || s === "—") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function secidToConceptUrl(secid) {
  if (!secid) return null;
  const [market, code] = String(secid).split(".");
  if (!code) return null;
  const c6 = String(code).padStart(6, "0").slice(-6);
  const c5 = String(code).padStart(5, "0").slice(-5);
  if (market === "0") return `https://quote.eastmoney.com/concept/sz${c6}.html`;
  if (market === "1") return `https://quote.eastmoney.com/concept/sh${c6}.html`;
  if (market === "116") return `https://quote.eastmoney.com/hk/${c5}.html`;
  return null;
}

async function fetchStockMetaFromConcept(secid) {
  const url = secidToConceptUrl(secid);
  if (!url) return null;
  try {
    const res = await fetchWithTimeout(url, FETCH_OPTIONS, 15000);
    if (!res.ok) return null;
    const html = await res.text();
    const bkMatch = html.match(/"bk_name"\s*:\s*"([^"]+)"/);
    if (bkMatch) {
      const industry = bkMatch[1].trim();
      const pe = parsePeFromConceptHtml(html);
      return { industry, pe };
    }
    const linkMatch = html.match(/\[([^\]]+)\]相关个股/);
    if (linkMatch) {
      const industry = linkMatch[1].trim();
      const pe = parsePeFromConceptHtml(html);
      return { industry, pe };
    }
    return null;
  } catch {
    return null;
  }
}

async function fetchStockMeta(secid) {
  const push2 = await fetchStockMetaFromPush2(secid);
  if (
    push2 &&
    (push2.industry ||
      (push2.pe != null && Number.isFinite(push2.pe)) ||
      push2.totalMktCapYi != null)
  ) {
    if (!push2.industry) {
      const concept = await fetchStockMetaFromConcept(secid);
      if (concept)
        return {
          ...push2,
          industry: concept.industry || "",
          pe: concept.pe ?? push2.pe ?? null,
        };
    }
    return push2;
  }
  const concept = await fetchStockMetaFromConcept(secid);
  if (concept)
    return {
      industry: concept.industry,
      pe: concept.pe ?? push2?.pe ?? null,
      totalMktCapYi: push2?.totalMktCapYi ?? null,
    };
  return { industry: "", pe: push2?.pe ?? null, totalMktCapYi: push2?.totalMktCapYi ?? null };
}

const CLIST_FS_A = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:1+t:3";
const CLIST_FS_HK = "m:116+t:1";

async function fetchPeFromClist(secids, maxPages = 5) {
  /** @type {Map<string, { pe: number | null, totalMktCapYi: number | null, industry: string }>} */
  const byCode = new Map();
  const needA = secids.filter((s) => /^[01]\./.test(s));
  const needHk = secids.filter((s) => /^116\./.test(s));
  const pages = maxPages;
  for (const fs of [CLIST_FS_A, CLIST_FS_HK]) {
    const list = fs === CLIST_FS_A ? needA : needHk;
    if (!list.length) continue;
    try {
      let all = [];
      for (let pn = 1; pn <= pages; pn++) {
        const url = `https://push2.eastmoney.com/api/qt/clist/get?pn=${pn}&pz=3000&fs=${encodeURIComponent(
          fs
        )}&fields=f12,f14,f116,f117,f162,f115,f163,f164,f127&fid=f162&ut=${EASTMONEY_UT}`;
        const res = await fetchWithTimeout(url, FETCH_OPTIONS, 20000);
        if (!res.ok) break;
        const j = await res.json();
        if (j.rc !== 0 || !j.data?.diff) break;
        const arr = Object.values(j.data.diff);
        all = all.concat(arr);
        if (arr.length < 3000) break;
        await sleep(100);
      }
      for (const d of all) {
        const raw = String(d.f12 || "").trim();
        if (!raw) continue;
        const market = fs === CLIST_FS_A ? (raw.startsWith("6") ? "1" : "0") : "116";
        const code = market === "116" ? raw.padStart(5, "0") : raw.padStart(6, "0");
        const secid = `${market}.${code}`;
        const pe = parsePeFromEastmoneyData(d);
        const totalMktCapYi = parseTotalMktCapYi(d);
        const industry = parseIndustryFromEastmoneyData(d);
        if (pe != null || totalMktCapYi != null || industry)
          byCode.set(secid, { pe, totalMktCapYi, industry });
      }
    } catch {
      /* ignore */
    }
  }
  return byCode;
}

function applyClistMeta(metaByKey, secidToKeys, secid, entry) {
  if (!entry) return;
  for (const key of secidToKeys.get(secid) || []) {
    const m = metaByKey.get(key) || { industry: "", pe: null, totalMktCapYi: null };
    metaByKey.set(key, {
      industry: entry.industry || m.industry,
      pe: entry.pe ?? m.pe,
      totalMktCapYi: entry.totalMktCapYi ?? m.totalMktCapYi,
    });
  }
}

async function enrichPivotStocks(pivot, onProgress = null) {
  const stockKeyToStock = new Map(pivot.stocks.map((s) => [`${s.stockCode}|${s.stockName}`, s]));
  const secidToKeys = new Map();
  for (const [key, s] of stockKeyToStock) {
    const secid = s?.eastSecid || stockCodeToSecid(s?.stockCode);
    if (!secid) continue;
    if (!secidToKeys.has(secid)) secidToKeys.set(secid, []);
    secidToKeys.get(secid).push(key);
  }
  const secidsToFetch = [...secidToKeys.keys()];
  const metaByKey = new Map();
  const total = secidsToFetch.length;
  const gapMs = CLOUD_FAST ? 60 : 80;

  for (let i = 0; i < secidsToFetch.length; i += META_CONCURRENCY) {
    const chunk = secidsToFetch.slice(i, i + META_CONCURRENCY);
    if (onProgress)
      onProgress(`正在拉取行情 (${Math.min(i + META_CONCURRENCY, total)}/${total})…`);
    const results = await Promise.all(chunk.map((secid) => fetchMetaForSecid(secid)));
    for (let j = 0; j < chunk.length; j++) {
      const secid = chunk[j];
      const meta = results[j];
      for (const key of secidToKeys.get(secid) || []) metaByKey.set(key, { ...meta });
    }
    if (i + META_CONCURRENCY < total) await sleep(gapMs);
  }

  const needClist = secidsToFetch.filter((secid) => {
    const keys = secidToKeys.get(secid) || [];
    return keys.some((k) => {
      const m = metaByKey.get(k);
      return !m?.pe || m.totalMktCapYi == null || !m.industry;
    });
  });
  if (needClist.length > 0) {
    if (onProgress) onProgress("正在批量补充 PE / 总市值…");
    const clistPe = await fetchPeFromClist(needClist, CLOUD_FAST ? 5 : 3);
    for (const secid of needClist) applyClistMeta(metaByKey, secidToKeys, secid, clistPe.get(secid));
  }

  let stillNoPeCap = secidsToFetch.filter((secid) => {
    const keys = secidToKeys.get(secid) || [];
    return keys.some((k) => {
      const m = metaByKey.get(k);
      return m?.pe == null || m?.totalMktCapYi == null;
    });
  });
  if (stillNoPeCap.length > 0) {
    if (onProgress) onProgress(`正在补全 PE / 总市值 (${stillNoPeCap.length})…`);
    for (let i = 0; i < stillNoPeCap.length; i += META_CONCURRENCY) {
      const chunk = stillNoPeCap.slice(i, i + META_CONCURRENCY);
      const metas = await Promise.all(
        chunk.map((secid) =>
          CLOUD_FAST ? fetchMetaForSecidWithConcept(secid) : fetchStockMeta(secid)
        )
      );
      for (let j = 0; j < chunk.length; j++) {
        const secid = chunk[j];
        const meta = metas[j];
        for (const key of secidToKeys.get(secid) || []) {
          const m = metaByKey.get(key) || { industry: "", pe: null, totalMktCapYi: null };
          metaByKey.set(key, mergeMeta(m, meta));
        }
      }
      if (i + META_CONCURRENCY < stillNoPeCap.length) await sleep(gapMs);
    }
  }

  let stillNoIndustry = secidsToFetch.filter((secid) => {
    const keys = secidToKeys.get(secid) || [];
    return keys.some((k) => !(metaByKey.get(k)?.industry));
  });

  if (stillNoIndustry.length > 0) {
    if (onProgress) onProgress(`正在补全行业 (${stillNoIndustry.length})…`);
    for (let i = 0; i < stillNoIndustry.length; i += META_CONCURRENCY) {
      const chunk = stillNoIndustry.slice(i, i + META_CONCURRENCY);
      await Promise.all(
        chunk.map(async (secid) => {
          const concept = await fetchStockMetaFromConcept(secid);
          if (!concept) return;
          for (const key of secidToKeys.get(secid) || []) {
            const m = metaByKey.get(key) || { industry: "", pe: null, totalMktCapYi: null };
            metaByKey.set(
              key,
              mergeMeta(m, {
                industry: concept.industry || "",
                pe: concept.pe ?? null,
                totalMktCapYi: null,
              })
            );
          }
        })
      );
      if (i + META_CONCURRENCY < stillNoIndustry.length) await sleep(gapMs);
    }
  }

  if (!CLOUD_FAST) {
    const stillNoPe = secidsToFetch.filter((secid) => {
      const keys = secidToKeys.get(secid) || [];
      return keys.some((k) => metaByKey.get(k)?.pe == null);
    });
    if (stillNoPe.length > 0 && onProgress) onProgress("正在按上一交易日补全 PE…");
    if (stillNoPe.length > 0) {
      for (let i = 0; i < stillNoPe.length; i += META_CONCURRENCY) {
        const chunk = stillNoPe.slice(i, i + META_CONCURRENCY);
        await Promise.all(
          chunk.map(async (secid) => {
            const meta = metaFromEastmoneyData(await eastmoneyStockGetData(secid));
            for (const key of secidToKeys.get(secid) || []) {
              const m = metaByKey.get(key) || { industry: "", pe: null, totalMktCapYi: null };
              metaByKey.set(key, {
                industry: m.industry || meta.industry,
                pe: meta.pe ?? m.pe,
                totalMktCapYi: meta.totalMktCapYi ?? m.totalMktCapYi,
              });
            }
          })
        );
        if (i + META_CONCURRENCY < stillNoPe.length) await sleep(gapMs);
      }
    }
  }

  for (const s of pivot.stocks) {
    const key = `${s.stockCode}|${s.stockName}`;
    const m = metaByKey.get(key) || { industry: "", pe: null, totalMktCapYi: null };
    s.industry = m.industry || "";
    s.pe = m.pe;
    s.totalMktCapYi = m.totalMktCapYi ?? null;
  }
}

async function getHoldingsPayload(code, onProgress = null) {
  const { fundName, quarters } = await collectQuarterHoldings(code, 15, onProgress);
  if (!quarters.length) return null;
  if (onProgress) onProgress(`已获取 ${quarters.length} 个季度，正在整理透视表…`);
  const pivot = buildPivot(quarters);
  await enrichPivotStocks(pivot, onProgress);
  if (onProgress) onProgress("即将完成…");
  return { fundName: fundName || code, quarters, pivot };
}

app.get("/api/holdings/:code/stream", async (req, res) => {
  const code = String(req.params.code || "").replace(/\D/g, "");
  if (!code) {
    return res.status(400).send("请输入有效的基金代码");
  }
  res.setHeader("Content-Type", "application/x-ndjson");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  const send = (obj) => res.write(JSON.stringify(obj) + "\n");
  send({
    progress:
      "已连接，开始查询（Render 免费版闲置后首次唤醒约需 1 分钟，请稍候）…",
  });
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  const heartbeat = setInterval(() => {
    send({ progress: "仍在处理，请勿关闭页面…" });
  }, 15000);
  try {
    const payload = await getHoldingsPayload(code, (msg) => send({ progress: msg }));
    if (!payload) {
      send({ error: "未获取到持仓数据" });
      return res.end();
    }
    send({ result: { ...payload, code } });
  } catch (e) {
    console.error(e);
    send({ error: e.message || "服务器错误" });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

app.get("/api/holdings/:code/excel", async (req, res) => {
  const code = String(req.params.code || "").replace(/\D/g, "");
  if (!code) {
    return res.status(400).send("请输入有效的基金代码");
  }
  try {
    const payload = await getHoldingsPayload(code);
    if (!payload) {
      return res.status(404).send("未获取到持仓数据");
    }
    const { buffer, filename } = await buildHoldingsWorkbook({
      fundName: payload.fundName,
      code,
      pivot: payload.pivot,
    });
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    );
    res.send(buffer);
  } catch (e) {
    console.error(e);
    res.status(500).send(e.message || "导出失败");
  }
});

app.get("/api/holdings/:code", async (req, res) => {
  const code = String(req.params.code || "").replace(/\D/g, "");
  if (!code) {
    return res.status(400).json({ error: "请输入有效的基金代码" });
  }
  try {
    const payload = await getHoldingsPayload(code);
    if (!payload) {
      return res.status(404).json({
        error: "未获取到持仓数据，请检查基金代码或该区间是否披露持仓",
      });
    }
    res.json({
      code,
      fundName: payload.fundName,
      quarters: payload.quarters,
      pivot: payload.pivot,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || "服务器错误" });
  }
});

app.post("/api/ai/summary", async (req, res) => {
  const { code, hint } = req.body || {};
  if (!code) {
    return res.status(400).json({ error: "缺少 code" });
  }
  try {
    const client = createAIClient();
    const completion = await client.chat.completions.create({
      model: "deepseek",
      messages: [
        {
          role: "system",
          content:
            "你是基金分析助手。根据用户提供的基金代码与简短提示，用中文给出 2-4 句、务实、不夸大、不构成投资建议的说明。",
        },
        {
          role: "user",
          content: `基金代码：${code}\n用户备注：${hint || "无"}\n请简要说明如何阅读季度持仓表（股数/市值变化含义）。`,
        },
      ],
      temperature: 0.5,
      max_tokens: 400,
    });
    const text = completion.choices?.[0]?.message?.content?.trim() || "";
    res.json({ text });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message || "AI 调用失败" });
  }
});

app.listen(PORT, () => {
  console.log(`基金持仓跟踪 http://localhost:${PORT}`);
});
