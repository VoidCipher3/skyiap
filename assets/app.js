/* Sky 商城各地區定價對照 — 全部前端邏輯。無框架、無 CDN。
 *
 * 資料來源（都由 scripts/fetch_store.py 產生）：
 *   store.json          商品 + 各地區價格。幣別不在商品裡，統一查 meta.regions
 *   store_diff.json     latest / history / catalog
 *   price_history.json  價格時間線 + 各日匯率快照
 *   loyalty.json        酬賓商店兌換品、點數與上下架履歷
 *   desc.{lang}.json    完整說明，第一次開明細視窗才載入
 *   assets/i18n/*.json  介面字串
 */

const LANG = window.APP_LANG || "en";
const SCHEMA = 1;

// 部署完 worker/ 底下的 Cloudflare Worker 後把網址貼在這裡。
// 留空的話刷新按鈕會顯示「尚未設定」，不會亂送 request。
const REFRESH_ENDPOINT = "https://skyiap.skydata.workers.dev";

const DEFAULT_REGIONS = ["TW", "CN", "US", "JP", "KR", "HK"];
const DEFAULT_BASE = { tw: "TWD", cn: "CNY", en: "USD", ja: "JPY", ko: "KRW" }[LANG] || "USD";
const BASE_CHOICES = ["TWD", "USD", "JPY", "KRW", "HKD", "CNY", "EUR", "GBP"];
const STORE_KEY = "sky-price-prefs-v1";
const PLAN_KEY = "sky-loyalty-plan-v1";
const TABS = ["price", "loyalty", "diff", "history", "tier", "version"];

// ---------------------------------------------------------------- 狀態

let T = {};                        // i18n
let tab = "price";
let store = null, meta = null, items = [];
let regions = [], regionCurrency = {};
let latest = null, changeLog = [], catalog = {}, diffMeta = {};
let priceHistory = null;
let tierData = null;               // tier_history.json：價位對照
let tierPick = { a: null, b: null }; // 價位對照的兩個日期（選項 value：s0…sN / cur）
let loyalty = null;                // loyalty.json：酬賓商店
let plan = { targets: [], have: 0, region: "", scope: "candles", skip: [] }; // 點數規劃器
let descriptions = null;           // desc.{lang}.json，延遲載入
let selectedRegions = new Set(DEFAULT_REGIONS);
let activeGroup = "";
let chartSku = null;
let wantedBase = null;             // 偏好的基準幣，等 <select> 有選項後才套得上

const $ = (id) => document.getElementById(id);
const esc = (t) => (t == null ? "" : String(t))
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const setMsg = (t) => { $("msg").textContent = t || ""; };

/** t("diff.title") / t("showing", {shown, all, regions}) */
function t(path, vars) {
  let v = T;
  for (const part of path.split(".")) v = v?.[part];
  if (typeof v !== "string") return path;
  return vars ? v.replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? `{${k}}`)) : v;
}

const nameOf = (o) => {
  const n = o?.name || {};
  return n[LANG] || n.en || n.tw || o?.sku || "";
};
const regionName = (code) => {
  const key = `regions.${code}`;
  const name = t(key);
  return name === key ? code : `${code} ${name}`;
};
const regionShort = (code) => regionName(code);

// ---------------------------------------------------------------- 偏好 / 網址

function readUrlState() {
  const q = new URLSearchParams(location.search);
  const out = {};
  const r = q.get("r");
  if (r) out.regions = r.split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
  for (const [key, param] of [["base", "b"], ["mode", "m"], ["sort", "s"],
                              ["query", "q"], ["group", "g"], ["tab", "t"],
                              ["tierA", "ta"], ["tierB", "tb"]]) {
    const v = q.get(param);
    if (v != null) out[key] = v;
  }
  if (q.has("a")) out.onlyActive = q.get("a") === "1";
  if (q.has("tx")) out.tierFx = q.get("tx") === "1";
  return out;
}

/** 寫回網址。用 replaceState，不要把每次點選都塞進上一頁。 */
function writeUrlState() {
  const q = new URLSearchParams();
  const sel = [...selectedRegions];
  const isDefault = sel.length === DEFAULT_REGIONS.length
    && DEFAULT_REGIONS.every(c => selectedRegions.has(c));
  if (sel.length && !isDefault) q.set("r", sel.join(","));
  // 基準幣永遠寫出來：它的預設值隨語言而異，省略會讓分享出去的連結
  // 在別的語言版本變成另一種幣別
  if ($("baseCurrency").value) q.set("b", $("baseCurrency").value);
  if ($("displayMode").value !== "converted") q.set("m", $("displayMode").value);
  if ($("sortMode").value !== "cheapest") q.set("s", $("sortMode").value);
  if ($("searchQ").value.trim()) q.set("q", $("searchQ").value.trim());
  if (activeGroup) q.set("g", activeGroup);
  if ($("onlyActive").checked) q.set("a", "1");
  if (tab !== "price") q.set("t", tab);
  if (tab === "tier") {
    if ($("tierA").value) q.set("ta", $("tierA").value);
    if ($("tierB").value) q.set("tb", $("tierB").value);
    if ($("tierFx").checked) q.set("tx", "1");
  }
  const qs = q.toString();
  // 一定要寫 window.history：模組裡有個叫 changeLog 的變數，
  // 早期版本命名成 history 時會遮蔽掉全域的 history，導致網址靜默不更新
  window.history.replaceState(null, "", qs ? `${location.pathname}?${qs}` : location.pathname);
}

/** 網址參數優先於 localStorage，別人分享給你的連結不會被自己的偏好蓋掉。 */
function loadPrefs() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || "{}"); } catch { /* 壞了就當沒有 */ }
  const url = readUrlState();

  const list = url.regions || (Array.isArray(saved.regions) ? saved.regions : null);
  if (list?.length) selectedRegions = new Set(list);

  const pick = (a, b) => (a != null ? a : b);
  // baseCurrency 的 <option> 要等抓到資料才生得出來，現在設 value 會落空
  wantedBase = pick(url.base, saved.base) || null;
  if (wantedBase) $("baseCurrency").value = wantedBase;
  const m = pick(url.mode, saved.mode); if (m) $("displayMode").value = m;
  const s = pick(url.sort, saved.sort); if (s) $("sortMode").value = s;
  if (url.query) $("searchQ").value = url.query;
  if (url.group) activeGroup = url.group;
  if (url.onlyActive) $("onlyActive").checked = true;
  if (url.tab && TABS.includes(url.tab)) tab = url.tab;
  tierPick = { a: url.tierA || null, b: url.tierB || null };
  $("tierFx").checked = !!pick(url.tierFx, saved.tierFx);
}

function savePrefs() {
  writeUrlState();
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      regions: [...selectedRegions], base: $("baseCurrency").value,
      mode: $("displayMode").value, sort: $("sortMode").value,
      tierFx: $("tierFx").checked,
    }));
  } catch { /* 無痕模式寫不進去，忽略 */ }
}

async function copyShareLink() {
  writeUrlState();
  const btn = $("copyLinkBtn");
  try {
    await navigator.clipboard.writeText(location.href);
  } catch {
    const ta = document.createElement("textarea");   // 非 https 時的老方法
    ta.value = location.href;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch { /* 真的不行就算了 */ }
    ta.remove();
  }
  btn.textContent = t("copied");
  setTimeout(() => { btn.textContent = t("copyLink"); }, 1600);
}

// ---------------------------------------------------------------- 匯率 / 金額

const rateTable = () => meta?.rates?.rates || {};
const hasRates = () => Object.keys(rateTable()).length > 1;
const currencyOf = (code) => regionCurrency[code] || "USD";

function convert(amount, from, to) {
  if (amount == null) return null;
  if (from === to) return amount;
  const r = rateTable();
  const rf = r[from], rt = r[to];
  if (!rf || !rt) return null;
  return (amount / rf) * rt;
}

/** 用某一天的匯率快照換算。折線圖必須用當時的匯率，不是今天的。 */
function convertAt(amount, from, to, rateMap) {
  if (amount == null || !rateMap) return null;
  if (from === to) return amount;
  const rf = rateMap[from], rt = rateMap[to];
  if (!rf || !rt) return null;
  return (amount / rf) * rt;
}

const ZERO_DECIMAL = ["JPY", "KRW", "TWD", "CLP", "IDR", "VND", "HUF", "ISK", "COP", "CRC"];
const NUM_FMT = {};
/** display: "symbol" 整欄同幣別時用；"code" 各國原幣並排時用，$ 會撞號。 */
function fmtMoney(amount, currency, display = "code") {
  if (amount == null) return "—";
  const key = `${currency}|${display}`;
  if (!NUM_FMT[key]) {
    const locale = { tw: "zh-Hant", cn: "zh-Hans", ja: "ja", ko: "ko" }[LANG] || "en";
    try {
      NUM_FMT[key] = new Intl.NumberFormat(locale, {
        style: "currency", currency, currencyDisplay: display,
        maximumFractionDigits: ZERO_DECIMAL.includes(currency) ? 0 : 2,
      });
    } catch {
      NUM_FMT[key] = { format: (v) => `${v.toFixed(2)} ${currency}` };
    }
  }
  return NUM_FMT[key].format(amount);
}

/** 單價專用：台幣、日圓這類平常不顯示小數的幣別，每點 29.8 和 30.0 的差別要看得到。 */
const RATE_FMT = {};
function fmtRate(amount, currency) {
  if (!RATE_FMT[currency]) {
    const locale = { tw: "zh-Hant", cn: "zh-Hans", ja: "ja", ko: "ko" }[LANG] || "en";
    const digits = ZERO_DECIMAL.includes(currency) ? 1 : 3;
    RATE_FMT[currency] = new Intl.NumberFormat(locale, {
      style: "currency", currency, currencyDisplay: "symbol",
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    });
  }
  return RATE_FMT[currency].format(amount);
}

// ---------------------------------------------------------------- 每列的計算

const orderedRegions = () => regions.filter(c => selectedRegions.has(c));

function computeRow(item) {
  const base = $("baseCurrency").value;
  const blocked = new Set(item.blocked || []);
  const cells = orderedRegions().map(code => {
    const amount = item.prices?.[code];
    return {
      code, amount,
      currency: currencyOf(code),
      blocked: blocked.has(code),
      converted: amount == null ? null : convert(amount, currencyOf(code), base),
    };
  });
  // 買不到的地區不參與最低／最高：把買不到的價格標成「最划算」會誤導
  const usable = cells.filter(c => c.converted != null && !c.blocked);
  const min = usable.length ? Math.min(...usable.map(c => c.converted)) : null;
  const max = usable.length ? Math.max(...usable.map(c => c.converted)) : null;
  const spread = (min != null && max > 0 && min > 0) ? Number((max / min - 1).toFixed(4)): null;
  const candles = item.candles || null;
  const points = item.points || null;
  return { cells, min, max, spread, base, candles,
           unit: (candles && min != null) ? Number((min / candles).toFixed(2)) : null,
           points, perPoint: (points && min != null) ? min / points : null,
           minCode: usable.find(c => c.converted === min)?.code || "" };
}

// ---------------------------------------------------------------- 篩選 / 排序

function matchQuery(item) {
  const q = $("searchQ").value.trim().toLowerCase();
  if (!q) return true;
  return [...Object.values(item.name || {}), item.sku, item.group]
    .some(v => (v || "").toLowerCase().includes(q));
}

function isLimitedActive(item) {
  if (!item.until) return false;          // 沒有結束時間 = 常駐
  const now = Date.now();
  const until = Date.parse(item.until);
  if (Number.isNaN(until)) return false;
  const from = item.from ? Date.parse(item.from) : null;
  if (from && !Number.isNaN(from) && now < from) return false;
  return now <= until;
}

function sortItems(rows) {
  const mode = $("sortMode").value || "cheapest";
  const withRow = rows.map(item => ({ item, row: computeRow(item) }));
  const byName = (a, b) => nameOf(a.item).localeCompare(nameOf(b.item),
    { tw: "zh-Hant", cn: "zh-Hans", ja: "ja", ko: "ko" }[LANG] || "en");

  withRow.sort((a, b) => {
    switch (mode) {
      case "cheapest":
      case "priciest": {
        const am = a.row.min, bm = b.row.min;
        if (am == null) return 1;
        if (bm == null) return -1;
        return (mode === "cheapest" ? am - bm : bm - am) || byName(a, b);
      }
      case "spread":
        return (b.row.spread ?? -1) - (a.row.spread ?? -1) || byName(a, b);
      case "unit":
      case "point": {
        // 沒有蠟燭數／點數的一律沉底，不然會跟有單價的混在一起看不出名堂
        const key = mode === "unit" ? "unit" : "perPoint";
        const au = a.row[key], bu = b.row[key];
        if (au == null && bu == null) return byName(a, b);
        if (au == null) return 1;
        if (bu == null) return -1;
        return au - bu || byName(a, b);
      }
      case "group":
        return (a.item.group || "").localeCompare(b.item.group || "") || byName(a, b);
      default:
        return byName(a, b);
    }
  });
  return withRow;
}

// ---------------------------------------------------------------- 倒數 / 履歷

function fmtDuration(ms) {
  const u = T.units || { d: "d", h: "h", m: "m", s: "s" };
  let sec = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(sec / 86400); sec %= 86400;
  const h = Math.floor(sec / 3600); sec %= 3600;
  const m = Math.floor(sec / 60); sec %= 60;
  // 只顯示最重要的兩個單位：剩三天不用報到秒，剩三分鐘才需要
  if (d) return `${d}${u.d} ${h}${u.h}`;
  if (h) return `${h}${u.h} ${m}${u.m}`;
  if (m) return `${m}${u.m} ${sec}${u.s}`;
  return `${sec}${u.s}`;
}

function countdownText(item, now = Date.now()) {
  if (!item.until) return null;
  const until = Date.parse(item.until);
  if (Number.isNaN(until)) return null;
  const from = item.from ? Date.parse(item.from) : null;
  if (from && !Number.isNaN(from) && now < from) return t("startsIn", { t: fmtDuration(from - now) });
  if (now <= until) return t("endsIn", { t: fmtDuration(until - now) });
  return t("endedAgo", { t: fmtDuration(now - until) });
}

function tickCountdowns() {
  if (tab !== "price") return;
  const now = Date.now();
  document.querySelectorAll("#priceTableWrap .countdown").forEach(el => {
    const s = countdownText({ until: el.dataset.until, from: el.dataset.from || "" }, now);
    if (s != null && el.textContent !== s) el.textContent = s;
  });
}

const DAY = 86400000;
function lifeText(item) {
  const L = item.life;
  if (!L) return "";
  const parts = [];
  if (L.run > 1) parts.push(t("life.run", { n: L.run }));
  if (L.back) parts.push(t("life.back", { d: L.back }));
  if (L.gone) {
    const days = Math.round((Date.now() - Date.parse(L.gone)) / DAY);
    if (Number.isFinite(days)) parts.push(t("life.gone", { n: Math.max(0, days) }));
  }
  return parts.join(" · ");
}

// ---------------------------------------------------------------- 價格表

function itemBadges(item) {
  const out = [];
  for (const code of item.labels || []) {
    out.push(`<span class="badge badge-label">${esc(t(`badges.${code}`) === `badges.${code}` ? code : t(`badges.${code}`))}</span>`);
  }
  if (item.points) out.push(`<span class="badge badge-points">${esc(t("badges.points", { n: item.points }))}</span>`);
  if (item.free) out.push(`<span class="badge badge-free">${esc(t("badges.free"))}</span>`);
  if (item.uses > 1) out.push(`<span class="badge">${esc(t("badges.uses", { n: item.uses }))}</span>`);
  if (item.switch_note) {
    out.push(`<span class="badge badge-switch" title="${esc(t("switchNote"))}">${esc(t("switchTag"))}</span>`);
  }
  if ((item.blocked || []).length) {
    out.push(`<span class="badge badge-warn">${esc(t("badges.unavailable"))}</span>`);
  }
  return out.join("");
}

function periodText(item) {
  return item.until ? t("until", { d: item.until.slice(0, 10) }) : t("permanent");
}

function renderPriceTable() {
  const wrap = $("priceTableWrap");
  const selected = orderedRegions();
  if (!selected.length) {
    wrap.innerHTML = `<div class="empty-table">${esc(t("emptyRegions"))}</div>`;
    $("dataMeta").textContent = "";
    return;
  }

  const onlyActive = $("onlyActive").checked;
  const filtered = items.filter(it =>
    (!activeGroup || it.group === activeGroup) &&
    (!onlyActive || isLimitedActive(it)) && matchQuery(it));

  const mode = $("displayMode").value || "converted";
  const base = $("baseCurrency").value;
  const showConverted = mode === "converted" && hasRates();
  const showUnit = showConverted && filtered.some(it => it.candles);
  const showPoint = showConverted && filtered.some(it => it.points);

  // 每燭單價排在商品後面、各地區之前：它是「哪個划算」的答案，
  // 放最後會被 37 欄地區擠到要橫向捲動才看得到
  const heads = [t("head.item")];
  if (showUnit) heads.push(t("head.unit"));
  if (showPoint) heads.push(t("head.point"));
  const nUnit = heads.length - 1;           // 商品後面有幾欄是「單價」類的摘要欄
  heads.push(...selected.map(regionShort));
  if (showConverted) heads.push(t("head.min"), t("head.max"), t("head.spread"));

  const sorted = sortItems(filtered);
  let html = `<table class="responsive-table price-table"><thead><tr>${
    heads.map((h, i) => {
      const cls = i === 0 ? ' class="col-item"' : (i <= nUnit ? ' class="unit-col"' : "");
      return `<th${cls}>${esc(h)}</th>`;
    }).join("")}</tr></thead><tbody>`;

  for (const { item, row } of sorted) {
    const cells = [];
    const cd = countdownText(item);
    const life = lifeText(item);
    const badges = itemBadges(item);

    cells.push(`<td class="name-cell" data-label="${esc(t("head.item"))}">
      <div class="item-line">
        ${item.image ? `<img class="item-img" src="${esc(item.image)}" alt="" loading="lazy">` : ""}
        <div class="item-text">
          <div class="item-name"><button type="button" class="item-link" data-chart="${esc(item.sku)}">${esc(nameOf(item))}</button></div>
          <div class="item-sub">
            <span>${esc(t(`groups.${item.group}`) === `groups.${item.group}` ? item.group : t(`groups.${item.group}`))} · ${esc(periodText(item))}</span>
            ${cd ? `<span class="countdown" data-until="${esc(item.until)}" data-from="${esc(item.from || "")}">${esc(cd)}</span>` : ""}
            ${life ? `<span class="life-tag">${esc(life)}</span>` : ""}
            ${badges}
          </div>
        </div>
      </div></td>`);

    if (showUnit) {
      cells.push(`<td class="price-cell unit" data-label="${esc(t("head.unit"))}">${
        row.unit != null
          ? `<div class="price-main">${esc(fmtMoney(row.unit, base, "symbol"))}</div>
             <div class="price-sub">${esc(row.candles)}${item.candle_type === "bonus" ? "+" : ""}</div>`
          : '<span class="dash">—</span>'}</td>`);
    }

    if (showPoint) {
      cells.push(`<td class="price-cell unit" data-label="${esc(t("head.point"))}">${
        row.perPoint != null
          ? `<div class="price-main">${esc(fmtRate(row.perPoint, base))}</div>
             <div class="price-sub">${esc(row.minCode)}</div>`
          : '<span class="dash">—</span>'}</td>`);
    }

    for (const c of row.cells) {
      const label = regionShort(c.code);
      if (c.amount == null) {
        cells.push(`<td class="price-cell dash" data-label="${esc(label)}">—</td>`);
        continue;
      }
      const isMin = showConverted && !c.blocked && row.min != null && Math.abs(c.converted - row.min) < 1e-9;
      const isMax = showConverted && !c.blocked && row.max != null && row.max !== row.min
        && Math.abs(c.converted - row.max) < 1e-9;
      const main = showConverted && c.converted != null
        ? fmtMoney(c.converted, base, "symbol")
        : fmtMoney(c.amount, c.currency, "code");
      const sub = showConverted && c.converted != null
        ? `<div class="price-sub">${esc(fmtMoney(c.amount, c.currency, "code"))}</div>` : "";
      const cls = ["price-cell", isMin && "cheapest", isMax && "priciest", c.blocked && "blocked"]
        .filter(Boolean).join(" ");
      cells.push(`<td class="${cls}" data-label="${esc(label)}"${
        c.blocked ? ` title="${esc(t("badges.unavailable"))}"` : ""}>
        <div class="price-main">${esc(main)}</div>${sub}</td>`);
    }

    if (showConverted) {
      cells.push(`<td class="price-cell summary" data-label="${esc(t("head.min"))}">${
        row.min != null ? esc(fmtMoney(row.min, base, "symbol")) : "—"}</td>`);
      cells.push(`<td class="price-cell summary" data-label="${esc(t("head.max"))}">${
        row.max != null ? esc(fmtMoney(row.max, base, "symbol")) : "—"}</td>`);
      cells.push(`<td class="price-cell summary spread" data-label="${esc(t("head.spread"))}">${
        row.spread != null ? `+${(row.spread * 100).toFixed(0)}%` : "—"}</td>`);
    }
    html += `<tr>${cells.join("")}</tr>`;
  }

  wrap.innerHTML = sorted.length ? html + "</tbody></table>"
    : `<div class="empty-table">${esc(t("emptyItems"))}</div>`;
  wrap.querySelectorAll("[data-chart]").forEach(b => { b.onclick = () => openDetail(b.dataset.chart); });
  tickCountdowns();

  let line = t("showing", { shown: sorted.length, all: items.length, regions: selected.length });
  if (meta?.fetched) line += ` · ${t("updated", { t: meta.fetched })}`;
  const r = meta?.rates;
  if (showConverted && r?.source) line += ` · ${t("rateNote", { date: (r.date || "").slice(0, 16), src: r.source })}`;
  else if (mode === "converted" && !hasRates()) line += ` · ${t("rateMissing")}`;
  $("dataMeta").textContent = line;
}

// ---------------------------------------------------------------- 酬賓商店

const rewards = () => loyalty?.items || [];
const isCandle = (it) => it.candle_type === "regular" || it.candle_type === "season";

function loadPlan() {
  try {
    const s = JSON.parse(localStorage.getItem(PLAN_KEY) || "{}");
    if (Array.isArray(s.targets)) plan.targets = s.targets;
    if (Array.isArray(s.skip)) plan.skip = s.skip;
    plan.have = clampPoints(s.have);
    if (typeof s.region === "string") plan.region = s.region;
    if (s.scope === "all") plan.scope = "all";
  } catch { /* 壞了就用預設 */ }
}
function savePlan() {
  try { localStorage.setItem(PLAN_KEY, JSON.stringify(plan)); } catch { /* 無痕模式寫不進去，忽略 */ }
}
function clampPoints(v) {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(99999, Math.max(0, n)) : 0;
}

/**
 * 湊到至少 need 點的省錢買法。cost 用最小貨幣單位的整數，避免小數誤差。
 *
 * 先求最低花費，再從「貴不到 1%」的買法裡挑購買次數最少的——不然會為了省
 * 0.37 美金，建議把最小包蠟燭買 42 次。
 *
 * row[j] = 湊到「至少 j 點」的最佳解，超過的部分併進 max(0, j - 點數)。
 * 只能買一次的由大到小掃，可以重複買的由小到大掃。
 */
const PLAN_SLACK = 0.01;
function cheapestPlan(pool, need) {
  const start = { cost: 0, count: 0, prev: null, item: null };
  const better = (a, b) => !b || a.cost < b.cost || (a.cost === b.cost && a.count < b.count);
  const step = (from, p) => from && { cost: from.cost + p.cost, count: from.count + 1, prev: from, item: p.item };
  const once = pool.filter(x => !x.repeat), many = pool.filter(x => x.repeat);

  const row = new Array(need + 1).fill(null);
  row[0] = start;
  const relax = (j, p) => {
    const n = step(row[Math.max(0, j - p.points)], p);
    if (n && better(n, row[j])) row[j] = n;
  };
  for (const p of once) for (let j = need; j >= 1; j--) relax(j, p);
  for (const p of many) for (let j = 1; j <= need; j++) relax(j, p);
  let best = row[need];
  if (!best) return null;

  // 第二輪多一維「最多買幾次」：grid[k][j]。量太大就略過，直接用最低花費那組
  const K = best.count, limit = best.cost * (1 + PLAN_SLACK);
  if (K > 1 && K * need * pool.length <= 2e7) {
    const grid = Array.from({ length: K + 1 }, () => {
      const g = new Array(need + 1).fill(null); g[0] = start; return g;
    });
    const relaxK = (k, j, p) => {
      const n = step(grid[k - 1][Math.max(0, j - p.points)], p);
      if (n && better(n, grid[k][j])) grid[k][j] = n;
    };
    for (const p of once) for (let k = K; k >= 1; k--) for (let j = need; j >= 1; j--) relaxK(k, j, p);
    for (const p of many) for (let k = 1; k <= K; k++) for (let j = 1; j <= need; j++) relaxK(k, j, p);
    const hit = grid.find(g => g[need] && g[need].cost <= limit);
    if (hit) best = hit[need];
  }
  const picked = new Map();
  for (let n = best; n.item; n = n.prev) picked.set(n.item, (picked.get(n.item) || 0) + 1);
  return { cost: best.cost, picked };
}

function planCandidates() {
  const r = plan.region;
  return items.filter(it => it.points > 0 && Number.isInteger(it.points)
    && it.prices?.[r] > 0 && !(it.blocked || []).includes(r)
    && (plan.scope === "all" || isCandle(it)));
}

function renderRewards() {
  $("rewardGrid").innerHTML = rewards().length ? rewards().map(it => {
    const on = plan.targets.includes(it.sku);
    const life = lifeText(it);
    const desc = it.desc?.[LANG] || it.desc?.en || "";
    return `<label class="reward${on ? " on" : ""}">
      <input type="checkbox" data-reward="${esc(it.sku)}"${on ? " checked" : ""}>
      ${it.image ? `<img src="${esc(it.image)}" alt="" loading="lazy">` : ""}
      <span class="reward-name">${esc(nameOf(it))}</span>
      <span class="reward-points">${esc(t("loyalty.points", { n: it.points }))}</span>
      ${desc ? `<span class="reward-desc">${esc(desc)}</span>` : ""}
      <span class="item-sub"><span>${esc(periodText(it))}</span>${
        life ? `<span class="life-tag">${esc(life)}</span>` : ""}${
        /^https:/.test(it.preview || "") ? `<a href="${esc(it.preview)}" target="_blank" rel="noopener noreferrer">${esc(t("loyalty.preview"))}</a>` : ""}</span>
    </label>`;
  }).join("") : `<div class="empty-table">${esc(t("loyalty.empty"))}</div>`;
  $("rewardGrid").querySelectorAll("[data-reward]").forEach(el => {
    el.onchange = () => {
      const sku = el.dataset.reward;
      plan.targets = el.checked ? [...plan.targets, sku] : plan.targets.filter(x => x !== sku);
      el.closest(".reward").classList.toggle("on", el.checked);
      savePlan(); renderPlanResult();
    };
  });
}

function renderPlanControls() {
  const codes = regions;
  if (!codes.includes(plan.region)) {
    plan.region = codes.find(c => currencyOf(c) === DEFAULT_BASE) || codes[0] || "";
  }
  $("planRegion").innerHTML = codes.map(c =>
    `<option value="${esc(c)}">${esc(regionName(c))} (${esc(currencyOf(c))})</option>`).join("");
  $("planRegion").value = plan.region;
  $("planScope").value = plan.scope;
  if (document.activeElement !== $("planHave")) $("planHave").value = plan.have;
}

function renderPlanPool() {
  const once = plan.scope === "all" ? planCandidates().filter(it => !isCandle(it)) : [];
  $("planPoolBox").classList.toggle("hidden", !once.length);
  $("planPool").innerHTML = once.map(it => `<label class="meta">
    <input type="checkbox" data-pool="${esc(it.sku)}"${plan.skip.includes(it.sku) ? "" : " checked"}>
    ${esc(nameOf(it))} · ${esc(t("loyalty.points", { n: it.points }))}</label>`).join("");
  $("planPool").querySelectorAll("[data-pool]").forEach(el => {
    el.onchange = () => {
      const sku = el.dataset.pool;
      plan.skip = el.checked ? plan.skip.filter(x => x !== sku) : [...plan.skip, sku];
      savePlan(); renderPlanResult();
    };
  });
}

function renderPlanResult() {
  const box = $("planResult");
  const say = (s) => { box.innerHTML = `<p class="meta">${esc(s)}</p>`; };
  const picked = rewards().filter(it => plan.targets.includes(it.sku));
  if (!picked.length) return say(t("loyalty.pick"));
  const total = picked.reduce((s, it) => s + it.points, 0);
  const need = Math.ceil(total - plan.have);
  if (need <= 0) return say(t("loyalty.enough", { total, left: plan.have - total }));

  const cur = currencyOf(plan.region);
  // 一般蠟燭排前面：同價同點數時優先推薦，不受季節限制
  const pool = planCandidates()
    .filter(it => isCandle(it) || !plan.skip.includes(it.sku))
    .sort((a, b) => (b.candle_type === "regular") - (a.candle_type === "regular"))
    .map(item => ({ item, points: item.points, repeat: isCandle(item),
                    cost: Math.round(item.prices[plan.region] * 100) }));
  const best = cheapestPlan(pool, need);
  if (!best) return say(t("loyalty.noPlan"));

  const cost = best.cost / 100;
  const rows = [...best.picked].sort((a, b) => b[0].points - a[0].points);
  const got = rows.reduce((s, [it, n]) => s + it.points * n, 0);
  const base = $("baseCurrency").value;
  const conv = base && base !== cur ? convert(cost, cur, base) : null;
  box.innerHTML = `
    <div class="plan-sum">
      <div><span>${esc(t("loyalty.need"))}</span><b>${esc(t("loyalty.points", { n: need }))}</b></div>
      <div><span>${esc(t("loyalty.cost"))}</span><b>${esc(fmtMoney(cost, cur, "code"))}</b>${
        conv != null ? `<small>≈ ${esc(fmtMoney(conv, base, "code"))}</small>` : ""}</div>
      <div><span>${esc(t("loyalty.perPoint"))}</span><b>${esc(fmtRate(cost / got, cur))}</b></div>
      <div><span>${esc(t("loyalty.left"))}</span><b>${esc(t("loyalty.points", { n: plan.have + got - total }))}</b></div>
    </div>
    <ul class="diff-list plan-list">${rows.map(([it, n]) => `<li><div class="diff-line">
      ${it.image ? `<img class="diff-img" src="${esc(it.image)}" alt="" loading="lazy">` : ""}
      <div class="diff-text"><div class="diff-name">${esc(nameOf(it))} × ${n}</div>
        <div class="diff-time">${esc(fmtMoney(it.prices[plan.region] * n, cur, "code"))} · ${esc(t("badges.points", { n: it.points * n }))}</div>
      </div></div></li>`).join("")}</ul>
    <p class="meta">${esc(t(plan.scope === "all" ? "loyalty.noteAll" : "loyalty.noteCandles"))}</p>`;
}

function renderRewardLog() {
  const names = loyalty?.catalog || {};
  const row = (sku, text, cls = "") => {
    const c = names[sku] || { sku };
    return `<li><div class="diff-line">${c.image ? `<img class="diff-img" src="${esc(c.image)}" alt="" loading="lazy">` : ""}
      <div class="diff-text"><div class="diff-name">${esc(nameOf(c) || sku)}<span class="diff-suffix">${esc(text)}</span></div>${cls}</div></div></li>`;
  };
  const list = loyalty?.history || [];
  $("rewardLog").innerHTML = list.length ? list.map((h, i) => `
    <details class="history-item"${i === 0 ? " open" : ""}>
      <summary><span class="history-time">${esc(h.at)}</span>
        <span class="history-sum">${esc(t("loyalty.logSum", { a: h.added.length, r: h.removed.length, c: h.changed.length }))}</span></summary>
      <div class="history-body"><ul class="diff-list">${
        h.added.map(s => row(s, t("isNew"))).join("")}${
        h.removed.map(s => row(s, t("gone"))).join("")}${
        h.changed.map(([s, a, b]) => row(s, "",
          `<div class="diff-changes"><span class="chg ${b > a ? "up" : "down"}">${esc(t("loyalty.change", { a, b }))}</span></div>`)).join("")
      }</ul></div>
    </details>`).join("") : `<p class="meta">${esc(t("loyalty.logEmpty"))}</p>`;
}

function renderLoyalty() {
  $("dataMeta").textContent = loyalty?.meta?.fetched ? t("updated", { t: loyalty.meta.fetched }) : "";
  renderRewards();
  renderPlanControls();
  renderPlanPool();
  renderPlanResult();
  renderRewardLog();
}

// ---------------------------------------------------------------- 變更 / 歷史

/** 歷史條目只存 sku，名稱與圖片一律查 catalog（永不刪除，所以查得到）。 */
function catalogEntry(sku) {
  return catalog[sku] || { name: { en: sku }, group: "", image: "" };
}

function diffItemHtml(entry, kind) {
  const c = catalogEntry(entry.sku);
  const group = t(`groups.${c.group}`) === `groups.${c.group}` ? c.group : t(`groups.${c.group}`);
  const suffix = kind === "removed" ? t("gone") : kind === "added" ? t("isNew") : "";
  let extra = "";
  if (kind === "changed" && entry.changes?.length) {
    extra = `<div class="diff-changes">${entry.changes.map(([region, from, to]) => {
      const cur = currencyOf(region);
      const dir = (from != null && to != null) ? (to > from ? "up" : "down") : "";
      return `<span class="chg ${dir}">${esc(regionShort(region))} ${
        esc(from != null ? fmtMoney(from, cur, "code") : "—")} → ${
        esc(to != null ? fmtMoney(to, cur, "code") : "—")}</span>`;
    }).join("")}</div>`;
  }
  return `<li>
    <div class="diff-line">
      ${c.image ? `<img class="diff-img" src="${esc(c.image)}" alt="" loading="lazy">` : ""}
      <div class="diff-text">
        <div class="diff-name">${esc(nameOf(c))}<span class="diff-suffix">${esc(suffix)}</span></div>
        <div class="diff-time">${esc(group)}</div>
      </div>
    </div>${extra}</li>`;
}

function renderDiffList(id, list, emptyText, kind) {
  $(id).innerHTML = list?.length
    ? list.map(x => diffItemHtml(x, kind)).join("")
    : `<li class="empty">${esc(emptyText)}</li>`;
}

function renderDiff() {
  const s = latest || {};
  const parts = [];
  if (s.at) parts.push(t("diff.recorded", { t: s.at }));
  if (s.unchanged_since) parts.push(t("diff.unchanged"));
  parts.push(t("diff.count", { n: diffMeta.history_count ?? changeLog.length,
                               limit: diffMeta.history_limit ?? "?" }));
  $("diffMeta").textContent = parts.join(" · ");
  $("dataMeta").textContent = t("diff.title");
  const rec = s.recorded;
  renderDiffList("diffAdded", s.added, rec ? t("diff.emptyAdd") : t("diff.none"), "added");
  renderDiffList("diffRemoved", s.removed, rec ? t("diff.emptyDel") : t("diff.none"), "removed");
  renderDiffList("diffChanged", s.changed, rec ? t("diff.emptyChg") : t("diff.none"), "changed");
}

function renderHistory() {
  $("dataMeta").textContent = t("history.title") + " · "
    + t("diff.count", { n: diffMeta.history_count ?? changeLog.length,
                        limit: diffMeta.history_limit ?? "?" });
  const wrap = $("historyWrap");
  if (!changeLog.length) {
    wrap.innerHTML = `<div class="empty-table">${esc(t("history.empty"))}</div>`;
    return;
  }
  wrap.innerHTML = changeLog.map(rec => {
    const [a, r, c] = rec.n || [0, 0, 0];
    const blocks = [["added", t("diff.added"), rec.added],
                    ["removed", t("diff.removed"), rec.removed],
                    ["changed", t("diff.changed"), rec.changed]].filter(([, , l]) => l?.length);
    return `<details class="history-item">
      <summary>
        <span class="history-time">${esc(rec.at || "")}</span>
        <span class="history-sum">${esc(t("history.summary", { a, r, c }))}</span>
      </summary>
      <div class="history-body">${blocks.map(([kind, head, list]) => `
        <div class="diff-block"><h3>${esc(head)}</h3>
          <ul class="diff-list">${list.map(x => diffItemHtml(x, kind)).join("")}</ul>
        </div>`).join("")}</div>
    </details>`;
  }).join("");
}

// ---------------------------------------------------------------- 價位對照

/*
 * 資料來自 data/tier_history.json（tools/tier_history.py 產生）。
 * 一列是一個美區價格級距，格子是該級距當時在架商品的當地價。
 * - 待定：所有紀錄裡都沒出現過的級距
 * - 當前無禮包：出現過，但所選時間點沒有在架商品（附最後一次看到的值）
 * - 變動標記只看當地價；勾「比較匯率」時換算數字會因匯率不同而不同，不算變動
 */
const LOCAL_FMT = {};
function fmtLocal(v) {
  const locale = { tw: "zh-Hant", cn: "zh-Hans", ja: "ja", ko: "ko" }[LANG] || "en";
  LOCAL_FMT[locale] ||= new Intl.NumberFormat(locale, { maximumFractionDigits: 2 });
  return LOCAL_FMT[locale].format(v);
}
const fmtLocalList = (vals) => vals.map(fmtLocal).join(" / ");

function tierRecords() {
  if (!tierData) return [];
  const list = (tierData.snapshots || []).map((s, i) => ({ id: `s${i}`, rec: s, known: s.known || {} }));
  if (tierData.current) list.push({ id: "cur", rec: tierData.current, known: tierData.known || {}, latest: true });
  return list;
}

function tierLabel(r) {
  return r.latest ? t("tier.latest", { at: r.rec.at }) : t("tier.snapshot", { at: r.rec.at });
}

function renderTierOptions() {
  const recs = tierRecords();
  const fill = (sel, want, fallback) => {
    sel.innerHTML = recs.map(r => `<option value="${esc(r.id)}">${esc(tierLabel(r))}</option>`).join("");
    const ids = recs.map(r => r.id);
    sel.value = ids.includes(want) ? want : fallback;
    sel.disabled = !recs.length;
  };
  // 預設：最早的快照 對 最新紀錄
  fill($("tierA"), tierPick.a, recs[0]?.id || "");
  fill($("tierB"), tierPick.b, recs[recs.length - 1]?.id || "");
  tierPick = { a: $("tierA").value, b: $("tierB").value };
}

function tierRows() {
  const fixed = tierData?.meta?.tiers || [];
  const seen = Object.keys(tierData?.known || {});
  return [...new Set([...fixed, ...seen])].sort((a, b) => parseFloat(a) - parseFloat(b));
}

/** 某時間點、某級距、某地區的狀態。 */
function tierCell(r, tier, code) {
  if (!(tier in (tierData.known || {}))) return { state: "tbd" };
  const present = r.rec.cells?.[tier];
  if (present) {
    const v = present[code];
    return v ? { state: "ok", v } : { state: "unknown" };
  }
  return { state: "none", last: r.known?.[tier]?.[code] || null };
}
const cmpVal = (c) => c.state === "ok" ? c.v : c.state === "none" && c.last ? c.last.v : null;

function convList(vals, code, base, rates) {
  if (!rates) return null;
  const out = vals.map(v => convertAt(v, currencyOf(code), base, rates));
  return out.some(x => x == null) ? null : out;
}
const fmtConvList = (vals, base) => vals.map(v => fmtMoney(v, base, "symbol")).join(" / ");

function tierCellHtml(A, B, a, b, code, fx, base) {
  const label = regionShort(code);
  if (b.state === "tbd") return `<td class="price-cell tier-tbd" data-label="${esc(label)}"><span class="tier-tag tag-tbd">${esc(t("tier.tbd"))}</span></td>`;
  if (b.state === "unknown") return `<td class="price-cell dash" data-label="${esc(label)}">${esc(t("tier.unknown"))}</td>`;

  const va = cmpVal(a), vb = cmpVal(b);
  const changed = va && vb && JSON.stringify(va) !== JSON.stringify(vb);
  let dir = "";
  if (changed) dir = (va.length === 1 && vb.length === 1) ? (vb[0] > va[0] ? "up" : "down") : "mixed";
  const arrow = { up: " ▲", down: " ▼", mixed: " ≠" }[dir] || "";
  const cls = ["price-cell", changed && `tier-chg ${dir}`].filter(Boolean).join(" ");

  if (b.state === "none") {
    const last = b.last ? `<div class="price-sub">${esc(t("tier.last", { v: fmtLocalList(b.last.v), d: b.last.seen }))}</div>` : "";
    const chg = changed ? `<div class="price-sub chg ${dir === "mixed" ? "" : dir}">${esc(`${fmtLocalList(va)} → ${fmtLocalList(vb)}${arrow}`)}</div>` : "";
    return `<td class="${cls}" data-label="${esc(label)}"><span class="tier-tag tag-none">${esc(t("tier.none"))}</span>${last}${chg}</td>`;
  }

  // b.state === "ok"
  const loc = changed ? `${fmtLocalList(va)} → ${fmtLocalList(vb)}${arrow}` : fmtLocalList(vb);
  let main = loc, sub = "";
  if (fx) {
    const cb = convList(vb, code, base, B.rec.rates);
    // A 那邊若是「當前無禮包」，比較用的是最後一次看到的值，沒有對應的匯率快照，
    // 只換算 B，A → B 留在當地價那行
    const ca = changed && a.state === "ok" ? convList(va, code, base, A.rec.rates) : null;
    if (cb) {
      main = ca ? `${fmtConvList(ca, base)} → ${fmtConvList(cb, base)}` : fmtConvList(cb, base);
      sub = loc;
    } else {
      sub = t("tier.noRate");
    }
  }
  const note = a.state === "none" ? t("tier.aNone") : "";
  return `<td class="${cls}" data-label="${esc(label)}">
    <div class="price-main">${esc(main)}</div>${sub ? `<div class="price-sub">${esc(sub)}</div>` : ""}${
    note ? `<div class="price-sub">${esc(note)}</div>` : ""}</td>`;
}

function renderTierTable() {
  const wrap = $("tierTableWrap");
  const recs = tierRecords();
  if (!tierData || !recs.length) {
    wrap.innerHTML = `<div class="empty-table">${esc(t("tier.empty"))}</div>`;
    $("dataMeta").textContent = "";
    $("tierNote").textContent = "";
    return;
  }
  const selected = orderedRegions();
  if (!selected.length) {
    wrap.innerHTML = `<div class="empty-table">${esc(t("emptyRegions"))}</div>`;
    return;
  }
  const A = recs.find(r => r.id === $("tierA").value) || recs[0];
  const B = recs.find(r => r.id === $("tierB").value) || recs[recs.length - 1];
  const fx = $("tierFx").checked && hasRates();
  const base = $("baseCurrency").value;

  let html = `<table class="responsive-table price-table tier-table"><thead><tr><th class="col-tier">${esc(t("tier.head"))}</th>${
    selected.map(c => `<th>${esc(regionShort(c))}<div class="th-cur">${esc(currencyOf(c))}</div></th>`).join("")}</tr></thead><tbody>`;
  let nChanged = 0;
  for (const tier of tierRows()) {
    const cells = selected.map(code => {
      const a = tierCell(A, tier, code), b = tierCell(B, tier, code);
      const va = cmpVal(a), vb = cmpVal(b);
      if (va && vb && JSON.stringify(va) !== JSON.stringify(vb)) nChanged++;
      return tierCellHtml(A, B, a, b, code, fx, base);
    });
    html += `<tr><td class="name-cell tier-name">USD ${esc(tier)}</td>${cells.join("")}</tr>`;
  }
  wrap.innerHTML = html + "</tbody></table>";

  const parts = [t("tier.compare", { a: tierLabel(A), b: tierLabel(B) }), t("tier.changedCount", { n: nChanged })];
  if (fx) {
    const rd = (r) => r.rec.rate_date ? String(r.rec.rate_date).slice(0, 16) : t("tier.unknown");
    parts.push(t("tier.rateDates", { a: rd(A), b: rd(B) }));
  }
  $("dataMeta").textContent = parts.join(" · ");
  $("tierNote").textContent = t("tier.note") + (fx ? " " + t("tier.fxNote") : "");
}

// ---------------------------------------------------------------- 版本紀錄

function renderVersion() {
  $("dataMeta").textContent = t("version.title");
  const list = Array.isArray(T.changelog) ? T.changelog : [];
  $("versionWrap").innerHTML = list.length ? list.map((v, i) => `
    <details class="history-item"${i === 0 ? " open" : ""}>
      <summary>
        <span class="history-time">v${esc(v.v)}</span>
        <span class="history-sum">${esc(v.date || t("version.noDate"))}</span>
      </summary>
      <div class="history-body"><ul class="version-list">${
        (v.items || []).map(x => `<li>${esc(x)}</li>`).join("")}</ul></div>
    </details>`).join("")
    : `<div class="empty-table">${esc(t("version.empty"))}</div>`;
}

// ---------------------------------------------------------------- 走勢圖

const LINE_COLORS = ["#93c5fd", "#86efac", "#fca5a5", "#fcd34d",
                     "#c4b5fd", "#5eead4", "#f9a8d4", "#fdba74"];
const CW = 720, CH = 260, PAD = { t: 14, r: 14, b: 26, l: 58 };

const seriesFor = (sku) => priceHistory?.series?.[sku] || null;

function hasSeries(sku) {
  const s = seriesFor(sku);
  return !!s && orderedRegions().some(c => (s[c] || []).length >= 2);
}

/**
 * 把一段期間的變化拆成「商城調價」與「匯率波動」。
 * 兩者相乘不是相加：(1+local)(1+fx) = 1+total。
 */
function splitChange(points, snaps, currency, base) {
  if (!points || points.length < 2) return null;
  const [d0, a0] = points[0], [d1, a1] = points[points.length - 1];
  const c0 = convertAt(a0, currency, base, snaps[d0]);
  const c1 = convertAt(a1, currency, base, snaps[d1]);
  if (c0 == null || c1 == null || c0 === 0 || a0 === 0) return null;
  const localPct = (a1 / a0) - 1, totalPct = (c1 / c0) - 1;
  return { from: d0, to: d1, currency, base, localFrom: a0, localTo: a1,
           baseFrom: c0, baseTo: c1, localPct, totalPct,
           fxPct: ((1 + totalPct) / (1 + localPct)) - 1, repriced: a0 !== a1 };
}

const pct = (v) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;
const pctCls = (v) => (Math.abs(v) < 0.0005 ? "" : v > 0 ? "up" : "down");

function chartLines(sku, mode, base) {
  const series = seriesFor(sku);
  const snaps = priceHistory?.rates || {};
  if (!series) return [];
  const out = [];
  let ci = 0;
  for (const code of orderedRegions()) {
    const pts = series[code] || [];
    if (pts.length < 2) continue;
    const currency = currencyOf(code);
    const mapped = [];
    for (const [date, amount] of pts) {
      const v = mode === "local"
        ? amount / pts[0][1] * 100                       // 指數化：起點 100，只反映調價
        : convertAt(amount, currency, base, snaps[date]);
      if (v != null) mapped.push({ date, t: Date.parse(date), v, raw: amount });
    }
    if (mapped.length < 2) continue;
    out.push({ code, currency, points: mapped, color: LINE_COLORS[ci++ % LINE_COLORS.length],
               split: splitChange(pts, snaps, currency, base) });
  }
  return out;
}

function buildChartSvg(lines, mode, base) {
  const allT = lines.flatMap(l => l.points.map(p => p.t));
  const allV = lines.flatMap(l => l.points.map(p => p.v));
  const t0 = Math.min(...allT), t1 = Math.max(...allT);
  let v0 = Math.min(...allV), v1 = Math.max(...allV);
  if (v1 === v0) { v0 -= 1; v1 += 1; }                 // 完全沒變動也要畫得出線
  const pad = (v1 - v0) * 0.12; v0 -= pad; v1 += pad;

  const iw = CW - PAD.l - PAD.r, ih = CH - PAD.t - PAD.b;
  const X = (x) => PAD.l + (t1 === t0 ? iw / 2 : (x - t0) / (t1 - t0) * iw);
  const Y = (y) => PAD.t + ih - (y - v0) / (v1 - v0) * ih;

  // 價格是階梯狀的（撐著不動然後跳一次），用斜線會假裝它在慢慢漲
  const path = (pts) => pts.map((p, i) => i === 0
    ? `M${X(p.t).toFixed(1)},${Y(p.v).toFixed(1)}`
    : `H${X(p.t).toFixed(1)}V${Y(p.v).toFixed(1)}`).join("");

  const fmtY = (v) => (mode === "local" ? v.toFixed(0) : fmtMoney(v, base, "symbol"));
  const grid = [0, .25, .5, .75, 1].map(f => v0 + (v1 - v0) * f).map(v => `
    <line class="grid" x1="${PAD.l}" y1="${Y(v).toFixed(1)}" x2="${CW - PAD.r}" y2="${Y(v).toFixed(1)}"/>
    <text class="axis" x="${PAD.l - 6}" y="${(Y(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(fmtY(v))}</text>`).join("");
  const dates = [t0, t1].map((x, i) => `
    <text class="axis" x="${i === 0 ? PAD.l : CW - PAD.r}" y="${CH - 8}"
      text-anchor="${i === 0 ? "start" : "end"}">${new Date(x).toISOString().slice(0, 10)}</text>`).join("");
  const paths = lines.map(l => `
    <path class="line" d="${path(l.points)}" stroke="${l.color}"/>
    ${l.points.map(p => `<circle cx="${X(p.t).toFixed(1)}" cy="${Y(p.v).toFixed(1)}" r="2.6" fill="${l.color}"/>`).join("")}`).join("");
  const legend = lines.map(l =>
    `<span class="legend-item"><i style="background:${l.color}"></i>${esc(regionShort(l.code))}</span>`).join("");

  return `<svg class="price-chart" viewBox="0 0 ${CW} ${CH}" preserveAspectRatio="xMidYMid meet" role="img">
      ${grid}${dates}${paths}</svg>
    <div class="chart-legend">${legend}</div>`;
}

function buildSplitTable(lines) {
  const rows = lines.map(l => {
    const s = l.split;
    if (!s) return `<tr><td>${esc(regionShort(l.code))}</td><td colspan="3" class="dash">${esc(t("fx.insufficient"))}</td></tr>`;
    return `<tr>
      <td>${esc(regionShort(l.code))}<div class="split-period">${esc(t("fx.period", { a: s.from, b: s.to }))}</div></td>
      <td class="num ${pctCls(s.localPct)}">${s.repriced ? esc(pct(s.localPct)) : `<span class="dash">${esc(t("fx.noReprice"))}</span>`}
        <div class="split-sub">${esc(fmtMoney(s.localFrom, s.currency, "code"))} → ${esc(fmtMoney(s.localTo, s.currency, "code"))}</div></td>
      <td class="num ${pctCls(s.fxPct)}">${esc(pct(s.fxPct))}</td>
      <td class="num strong ${pctCls(s.totalPct)}">${esc(pct(s.totalPct))}
        <div class="split-sub">${esc(fmtMoney(s.baseFrom, s.base, "symbol"))} → ${esc(fmtMoney(s.baseTo, s.base, "symbol"))}</div></td>
    </tr>`;
  }).join("");
  return `<h3 class="split-head">${esc(t("fx.heading"))}</h3>
    <div class="table-wrap split-wrap"><table class="split-table">
      <thead><tr><th></th><th>${esc(t("fx.repriced"))}</th><th>${esc(t("fx.rate"))}</th><th>${esc(t("fx.total"))}</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p class="meta chart-hint">${esc(t("chart.hint"))}</p>`;
}

/** 每個轉折點的實際數字。SVG 的 hover tooltip 手機看不到，所以另外列一份。 */
function buildPointTable(lines, base) {
  const rows = lines.map(l => {
    const snaps = priceHistory?.rates || {};
    const pts = l.points.map(p => {
      const conv = convertAt(p.raw, l.currency, base, snaps[p.date]);
      return `<tr>
        <td class="pt-date">${esc(p.date)}</td>
        <td class="num">${esc(fmtMoney(p.raw, l.currency, "code"))}</td>
        <td class="num">${conv != null ? esc(fmtMoney(conv, base, "symbol")) : "—"}</td></tr>`;
    }).join("");
    return `<div class="pt-block">
      <h4><i style="background:${l.color}"></i>${esc(regionName(l.code))}</h4>
      <table class="pt-table"><thead><tr>
        <th>${esc(t("chart.date"))}</th><th>${esc(t("chart.localPrice"))}</th><th>${esc(t("chart.basePrice"))}</th>
      </tr></thead><tbody>${pts}</tbody></table></div>`;
  }).join("");
  return `<details class="point-details"><summary>${esc(t("chart.points"))}</summary>
    <div class="pt-grid">${rows}</div></details>`;
}

async function ensureDescriptions() {
  if (descriptions) return descriptions;
  try {
    const d = await fetchJson(`desc.${LANG}`);
    descriptions = d?.desc || {};
  } catch {
    descriptions = {};       // 拿不到說明不該讓整個視窗開不起來
  }
  return descriptions;
}

function renderDetail() {
  if (!chartSku) return;
  const item = items.find(i => i.sku === chartSku) || { sku: chartSku, ...catalogEntry(chartSku) };
  const mode = $("chartMode").value || "converted";
  const base = $("baseCurrency").value;
  const lines = chartLines(chartSku, mode, base);

  $("chartTitle").textContent = nameOf(item) || chartSku;

  const head = [];
  const preview = item.preview || "";
  if (preview) {
    head.push(/\.mp4($|[?#])/i.test(preview)
      ? `<video class="item-preview" src="${esc(preview)}" autoplay loop muted playsinline></video>`
      : `<img class="item-preview" src="${esc(preview)}" alt="">`);
  } else if (item.image) {
    head.push(`<img class="item-preview item-preview-static" src="${esc(item.image)}" alt="">`);
  }
  const desc = descriptions?.[chartSku] || "";
  if (desc) head.push(`<p class="item-desc">${esc(desc)}</p>`);
  if (item.switch_note && !desc) head.push(`<p class="item-desc">${esc(t("switchNote"))}</p>`);
  const badges = itemBadges(item);
  if (badges) head.push(`<div class="item-sub detail-badges">${badges}</div>`);

  $("chartBody").innerHTML =
    (head.length ? `<div class="detail-head">${head.join("")}</div>` : "") +
    (lines.length
      ? buildChartSvg(lines, mode, base) + buildPointTable(lines, base) + buildSplitTable(lines)
      : `<div class="empty-table">${esc(t("chart.noData"))}</div>`);
  $("chartMode").classList.toggle("hidden", !lines.length);
}

async function openDetail(sku) {
  chartSku = sku;
  $("chartModal").classList.remove("hidden");
  $("chartModal").setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
  renderDetail();
  await ensureDescriptions();       // 說明第一次開視窗才載入
  if (chartSku === sku) renderDetail();
}

function closeDetail() {
  chartSku = null;
  $("chartModal").classList.add("hidden");
  $("chartModal").setAttribute("aria-hidden", "true");
  document.body.style.overflow = "";
}

// ---------------------------------------------------------------- 控制項

function renderRegionChips() {
  const el = $("regionChips");
  el.innerHTML = regions.map(code => {
    const on = selectedRegions.has(code);
    return `<button type="button" class="chip${on ? " active-chip" : ""}" data-region="${esc(code)}">
      ${esc(regionName(code))} <span class="chip-cur">${esc(currencyOf(code))}</span></button>`;
  }).join("");
  el.querySelectorAll("[data-region]").forEach(btn => {
    btn.onclick = () => {
      const c = btn.dataset.region;
      selectedRegions.has(c) ? selectedRegions.delete(c) : selectedRegions.add(c);
      renderRegionChips(); savePrefs(); renderTab();
    };
  });
}

function renderGroupChips() {
  const groups = [...new Set(items.map(i => i.group))];
  const el = $("groupChips");
  const mk = (key, label) =>
    `<button type="button" class="chip${activeGroup === key ? " active-chip" : ""}" data-group="${esc(key)}">${esc(label)}</button>`;
  el.innerHTML = mk("", t("groupsAll")) + groups.map(g => {
    const label = t(`groups.${g}`);
    return mk(g, label === `groups.${g}` ? g : label);
  }).join("");
  el.querySelectorAll("[data-group]").forEach(btn => {
    btn.onclick = () => { activeGroup = btn.dataset.group; renderGroupChips(); writeUrlState(); renderTab(); };
  });
}

function renderBaseOptions() {
  const sel = $("baseCurrency");
  const available = new Set(Object.keys(rateTable()));
  const list = [...new Set([...BASE_CHOICES, ...regions.map(currencyOf)])]
    .filter(c => !available.size || available.has(c));
  const current = wantedBase || sel.value || DEFAULT_BASE;
  sel.innerHTML = list.map(c => `<option value="${esc(c)}">${esc(c)}</option>`).join("");
  sel.value = list.includes(current) ? current : (list.includes(DEFAULT_BASE) ? DEFAULT_BASE : list[0]);
  wantedBase = null;              // 只套用一次，之後以使用者當下的選擇為準
  sel.disabled = !hasRates();
}

function renderTab() {
  if (tab === "price") renderPriceTable();
  else if (tab === "diff") renderDiff();
  else if (tab === "tier") renderTierTable();
  else if (tab === "loyalty") renderLoyalty();
  else if (tab === "version") renderVersion();
  else renderHistory();
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);
function setTab(name) {
  tab = name;
  TABS.forEach(n => {
    $(`tab${cap(n)}`).classList.toggle("active-tab", n === name);
    $(`panel${cap(n)}`).classList.toggle("hidden", n !== name);
  });
  // 價位對照沿用基準幣與地區勾選；搜尋、分類、排序、顯示模式對它沒有意義，藏起來
  $("priceControls").classList.toggle("hidden", name !== "price" && name !== "tier");
  $("priceControls").classList.toggle("tier-mode", name === "tier");
  writeUrlState();
  renderTab();
}

function applyStaticText() {
  document.title = t("title");
  $("pageTitle").textContent = t("title");
  $("hint").textContent = t("hint");
  $("disclaimer").textContent = t("disclaimer");
  $("siteFooter").textContent = t("footer");
  $("tabPrice").textContent = t("tabs.price");
  $("tabLoyalty").textContent = t("tabs.loyalty");
  $("noticeTag").textContent = t("notice.tag");
  $("noticeText").textContent = t("notice.text");
  $("noticeLink").textContent = t("notice.link");
  for (const [id, key] of [["loyaltyNote", "note"], ["planH", "plan"], ["planHint", "planHint"],
                           ["planHaveLabel", "have"], ["planRegionLabel", "region"],
                           ["planScopeLabel", "scope"], ["planPoolH", "pool"], ["rewardLogH", "log"]]) {
    $(id).textContent = t(`loyalty.${key}`);
  }
  $("planScope").querySelectorAll("option").forEach(o => {
    o.textContent = t(o.value === "all" ? "loyalty.scopeAll" : "loyalty.scopeCandles");
  });
  $("tabDiff").textContent = t("tabs.diff");
  $("tabHistory").textContent = t("tabs.history");
  $("tabTier").textContent = t("tabs.tier");
  $("tabVersion").textContent = t("tabs.version");
  $("tierALabel").textContent = t("tier.dateA");
  $("tierBLabel").textContent = t("tier.dateB");
  $("tierFxLabel").textContent = t("tier.fx");
  $("searchQ").placeholder = t("search");
  $("baseLabel").textContent = t("baseLabel");
  $("modeLabel").textContent = t("modeLabel");
  $("sortLabel").textContent = t("sortLabel");
  $("onlyActiveLabel").textContent = t("onlyActive");
  $("regionsLabel").textContent = t("regionsLabel");
  $("regionAll").textContent = t("all");
  $("regionNone").textContent = t("none");
  $("regionDefault").textContent = t("default");
  $("copyLinkBtn").textContent = t("copyLink");
  $("diffAddedH").textContent = t("diff.added");
  $("diffRemovedH").textContent = t("diff.removed");
  $("diffChangedH").textContent = t("diff.changed");
  $("chartClose").textContent = t("chart.close");
  $("refreshPassword").placeholder = t("refresh.placeholder");
  $("refreshBtn").textContent = t("refresh.button");
  $("displayMode").querySelectorAll("option").forEach(o => { o.textContent = t(`modes.${o.value}`); });
  $("sortMode").querySelectorAll("option").forEach(o => { o.textContent = t(`sorts.${o.value}`); });
  $("chartMode").querySelectorAll("option").forEach(o => {
    o.textContent = t(o.value === "local" ? "chart.local" : "chart.converted");
  });
}

// ---------------------------------------------------------------- 密碼刷新

async function triggerRefresh() {
  const el = $("refreshStatus");
  const pwd = $("refreshPassword").value;
  if (!REFRESH_ENDPOINT) { el.textContent = t("refresh.notConfigured"); return; }
  if (!pwd) return;
  el.textContent = t("refresh.triggering");
  $("refreshBtn").disabled = true;
  try {
    const r = await fetch(REFRESH_ENDPOINT, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: pwd }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok && data.ok) { el.textContent = t("refresh.success"); $("refreshPassword").value = ""; }
    else if (r.status === 401) el.textContent = t("refresh.wrongPassword");
    else if (r.status === 429) el.textContent = t("refresh.tooSoon", { s: data.retry_after ?? "?" });
    else el.textContent = t("refresh.error");
  } catch {
    el.textContent = t("refresh.error");
  } finally {
    $("refreshBtn").disabled = false;
  }
}

// ---------------------------------------------------------------- 載入

/**
 * cache: "no-cache" 的語意是「一定要向伺服器確認」而不是「不要快取」，
 * 所以會送 If-None-Match，沒變就拿 304 空回應。
 * 用 ?_=timestamp 當 cache buster 會讓 ETag 完全失效，每次都整份重抓。
 */
async function fetchJson(name) {
  const r = await fetch(`../data/${name}.json`, { cache: "no-cache" });
  if (!r.ok) throw new Error(t("fetchError", { n: name }));
  return r.json();
}

async function loadAll() {
  setMsg("…");
  try {
    const [s, d, h, th, ly] = await Promise.all([
      fetchJson("store"),
      fetchJson("store_diff").catch(() => ({})),
      fetchJson("price_history").catch(() => null),
      fetchJson("tier_history").catch(() => null),
      fetchJson("loyalty").catch(() => null),
    ]);
    if (s.schema && s.schema !== SCHEMA) {
      setMsg(`⚠ data schema ${s.schema} ≠ app schema ${SCHEMA}`);
    }
    store = s; meta = s.meta; items = s.items || [];
    regions = (meta.regions || []).map(r => r.code);
    regionCurrency = Object.fromEntries((meta.regions || []).map(r => [r.code, r.currency]));
    latest = d?.latest || null;
    changeLog = d?.history || [];
    catalog = d?.catalog || {};
    diffMeta = d?.meta || {};
    priceHistory = h;
    tierData = th;
    loyalty = ly || loyalty;
    renderTierOptions();

    const available = new Set(regions);
    const kept = [...selectedRegions].filter(c => available.has(c));
    selectedRegions = new Set(kept.length ? kept : DEFAULT_REGIONS.filter(c => available.has(c)));

    renderBaseOptions();
    renderRegionChips();
    renderGroupChips();
    // 模擬資料要看得出來，免得不小心當成真價格或直接部署上線
    setMsg(meta?.demo ? t("demoWarning") : "");
    renderTab();
    if (chartSku) renderDetail();

    const parts = [];
    if (meta?.fetched) parts.push(t("updated", { t: meta.fetched }));
    if (meta?.failed_regions?.length) parts.push(`⚠ ${meta.failed_regions.join(", ")}`);
    $("fetchMeta").textContent = parts.join(" · ");
  } catch (e) {
    setMsg(e.message);
  }
}

// ---------------------------------------------------------------- 啟動

async function init() {
  try {
    const r = await fetch(`../assets/i18n/${LANG}.json`, { cache: "no-cache" });
    T = await r.json();
  } catch {
    document.body.innerHTML = `<p style="padding:24px;color:#fca5a5">
      Failed to load language file: assets/i18n/${LANG}.json</p>`;
    return;
  }

  applyStaticText();
  loadPrefs();
  loadPlan();
  setTab(tab);

  $("tabPrice").onclick = () => setTab("price");
  $("tabLoyalty").onclick = () => setTab("loyalty");
  $("planHave").oninput = () => { plan.have = clampPoints($("planHave").value); savePlan(); renderPlanResult(); };
  $("planRegion").onchange = () => { plan.region = $("planRegion").value; savePlan(); renderPlanPool(); renderPlanResult(); };
  $("planScope").onchange = () => { plan.scope = $("planScope").value; savePlan(); renderPlanPool(); renderPlanResult(); };
  $("tabDiff").onclick = () => setTab("diff");
  $("tabHistory").onclick = () => setTab("history");
  $("tabTier").onclick = () => setTab("tier");
  $("tabVersion").onclick = () => setTab("version");
  $("tierA").onchange = () => { tierPick.a = $("tierA").value; writeUrlState(); renderTab(); };
  $("tierB").onchange = () => { tierPick.b = $("tierB").value; writeUrlState(); renderTab(); };
  $("tierFx").onchange = () => { savePrefs(); renderTab(); };
  $("searchQ").oninput = () => { writeUrlState(); renderTab(); };
  $("onlyActive").onchange = () => { writeUrlState(); renderTab(); };
  $("baseCurrency").onchange = () => { savePrefs(); renderTab(); if (chartSku) renderDetail(); };
  $("displayMode").onchange = () => { savePrefs(); renderTab(); };
  $("sortMode").onchange = () => { savePrefs(); renderTab(); };
  $("regionAll").onclick = () => { selectedRegions = new Set(regions); renderRegionChips(); savePrefs(); renderTab(); };
  $("regionNone").onclick = () => { selectedRegions = new Set(); renderRegionChips(); savePrefs(); renderTab(); };
  $("regionDefault").onclick = () => {
    const av = new Set(regions);
    selectedRegions = new Set(DEFAULT_REGIONS.filter(c => av.has(c)));
    renderRegionChips(); savePrefs(); renderTab();
  };
  $("copyLinkBtn").onclick = copyShareLink;
  $("refreshBtn").onclick = triggerRefresh;
  $("refreshPassword").onkeydown = (e) => { if (e.key === "Enter") triggerRefresh(); };
  $("chartClose").onclick = closeDetail;
  $("chartMode").onchange = renderDetail;
  $("chartModal").onclick = (e) => { if (e.target.id === "chartModal") closeDetail(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });

  await loadAll();
  setInterval(loadAll, 5 * 60 * 1000);   // 資料每 30 分更新，這裡每 5 分 revalidate
  setInterval(tickCountdowns, 1000);
}

init();
