"use strict";
// ---------- storage: everything lives on this device (IndexedDB) ----------
const idb = new Promise((res, rej) => {
  const r = indexedDB.open("ledger", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("kv");
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const kv = async (mode, fn) => {
  const db = await idb;
  return new Promise((res, rej) => {
    const t = db.transaction("kv", mode), q = fn(t.objectStore("kv"));
    t.oncomplete = () => res(q.result); t.onerror = t.onabort = () => rej(t.error);
  });
};
const load = (k) => kv("readonly", (s) => s.get(k));
const store = (k, v) => kv("readwrite", (s) => s.put(v, k));

const now = () => new Date();
const pad = (n) => String(n).padStart(2, "0");
const today = () => `${now().getFullYear()}-${pad(now().getMonth() + 1)}-${pad(now().getDate())}`;
const ym = (y, m) => y * 12 + m - 1;
const fmt = (n) => Math.round(n).toLocaleString("zh-TW");
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

const SECTIONS = { asset: "資產", income: "收入", expense: "支出" };
const DEFAULT_ITEMS = [["asset", "現金"], ["asset", "銀行帳戶"], ["income", "薪資"], ["income", "其他收入"], ["expense", "信用卡", true], ["expense", "現金支出"], ["expense", "其他支出"]];
function freshData() {
  const y = now().getFullYear();
  return { v: 1, years: [y], items: DEFAULT_ITEMS.map(([section, name, card]) => ({ id: uid(), year: y, section, name, key: uid(), card: !!card })),
    categories: ["生活", "餐飲", "交通", "娛樂", "購物", "醫療", "旅遊", "其他"], entries: [], assets: {}, plans: [], payments: [] };
}
let data, cfg = { url: "", key: "", lastBackup: "", dirty: false };
let view = "month", Y = now().getFullYear(), M = now().getMonth() + 1, query = "";

async function commit() {
  cfg.dirty = true;
  try { await store("data", data); await store("cfg", cfg); }
  catch (e) { toast("儲存失敗，這次變更沒有存到手機：" + e.message); throw e; }
  render();
}

// ---------- calculations ----------
function planRows(y, m) {
  const i = ym(y, m), out = [];
  for (const p of data.plans) {
    if (i < p.start || (p.end != null && i > p.end) || p.skip.includes(i)) continue;
    let amount = p.amounts[0].amount;
    for (const a of p.amounts) if (a.from <= i) amount = a.amount;
    if (p.over[i] != null) amount = p.over[i];
    const day = Math.min(p.day, new Date(y, m, 0).getDate());
    out.push({ id: `${p.id}@${i}`, plan: p, kind: p.kind, item: p.item, name: p.name, cat: p.cat, amount, date: `${y}-${pad(m)}-${pad(day)}`, y, m });
  }
  return out;
}
const monthRows = (y, m) => data.entries.filter((e) => e.y === y && e.m === m).concat(planRows(y, m));
const itemsOf = (y, section) => data.items.filter((i) => i.year === y && i.section === section);
const itemName = (y, key) => (data.items.find((i) => i.year === y && i.key === key) || data.items.find((i) => i.key === key) || { name: "（已刪除項目）" }).name;
const sum = (rows) => rows.reduce((a, r) => a + r.amount, 0);
function totals(y, m) {
  const rows = monthRows(y, m);
  const income = sum(rows.filter((r) => r.kind === "income")), expense = sum(rows.filter((r) => r.kind === "expense"));
  const assets = itemsOf(y, "asset").reduce((a, i) => a + (data.assets[`${y}-${m}-${i.key}`] || 0), 0);
  return { income, expense, assets, balance: income - expense, net: assets + income - expense };
}

// ---------- tiny DOM helpers (user text is only ever set as text) ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (v === true) el.setAttribute(k, "");
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((c) => c != null && c !== false));
  return el;
}
const $ = (id) => document.getElementById(id);
let toastTimer;
function toast(msg) { const t = $("toast"); t.textContent = msg; t.className = "show"; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.className = ""), 4000); }
const btn = (text, onclick, cls, extra) => h("button", { type: "button", class: cls, onclick, ...extra }, text);
const money = (n, cls) => h("span", { class: `num ${cls || ""}` }, fmt(n));
const row = (left, sub, right, onclick) => h("div", { class: "row", onclick, role: onclick ? "button" : null }, h("span", {}, left, sub && h("small", {}, sub)), right);
const card = (title, extra, ...kids) => h("section", { class: "card" }, title && h("h2", {}, title, extra), ...kids);
const field = (label, el) => h("label", {}, label, el);
const input = (type, value, extra) => h("input", { type, value: value ?? "", ...extra });
const select = (options, value, extra) => { const s = h("select", extra, options.map(([v, t]) => h("option", { value: v }, t))); s.value = value ?? ""; return s; };
const intOf = (el, label) => { const s = el.value.replace(/,/g, "").trim(), n = Number(s); if (!s || !Number.isSafeInteger(n)) throw new Error(`${label}請填整數`); return n; };

function sheet(title, body, onSave, extra) {
  const d = $("dlg");
  const form = h("form", {
    onsubmit: async (ev) => {
      ev.preventDefault();
      try { if ((await onSave()) !== false) d.close(); } catch (e) { toast(e.message); }
    },
  }, h("h3", {}, title), body, h("div", { class: "acts" }, btn("取消", () => d.close()), h("button", { class: "main" }, "儲存")), extra);
  d.replaceChildren(form); d.showModal();
}
const close = () => $("dlg").close();

// ---------- entry form ----------
function entryForm(entry, preset) {
  const e = entry || { kind: "expense", date: today(), y: view === "month" ? Y : now().getFullYear(), m: view === "month" ? M : now().getMonth() + 1, ...preset };
  const kind = select([["expense", "支出"], ["income", "收入"]], e.kind);
  const post = input("month", `${e.y}-${pad(e.m)}`, { required: true });
  const item = select([], "");
  const fill = () => {
    const year = Number(post.value.slice(0, 4)), list = itemsOf(year, kind.value);
    item.replaceChildren(...list.map((i) => h("option", { value: i.key }, i.name)));
    if (list.some((i) => i.key === e.item)) item.value = e.item;
  };
  kind.onchange = fill; post.onchange = fill; fill();
  const mode = select([["once", "一般"], ["split", "分期"], ["fixed", "每月固定"]], "once");
  const periods = input("number", 3, { min: 2, max: 60, inputmode: "numeric" });
  const periodsBox = field("期數", periods); periodsBox.hidden = true;
  mode.onchange = () => (periodsBox.hidden = mode.value !== "split");
  const amount = input("text", e.amount, { inputmode: "numeric", required: true, autofocus: !entry });
  const name = input("text", e.name, { maxlength: 100, placeholder: "可不填" });
  const date = input("date", e.date, { required: true });
  const cat = select([["", "未分類"], ...data.categories.map((c) => [c, c])], e.cat);
  const wide = (el) => (el.classList.add("wide"), el);
  const itemBox = field("項目", item); if (entry) wide(itemBox);
  sheet(entry ? "編輯明細" : "新增記帳", h("div", { class: "fields" },
    h("div", { class: "wide amt" }, field("金額", amount), h("button", { class: "main" }, "記帳")), field("類型", kind), field("掛帳月份", post), itemBox, !entry && field("記帳方式", mode), !entry && wide(periodsBox),
    wide(field("名稱（選填）", name)), field("交易日期", date), field("類別（支出用）", cat),
  ), async () => {
    const [y, m] = post.value.split("-").map(Number), n = intOf(amount, "金額");
    if (!y || !m) throw new Error("請選掛帳月份");
    if (!data.years.includes(y)) throw new Error(`請先在設定新增 ${y} 年帳本`);
    if (!item.value) throw new Error("這個年度還沒有可用項目");
    const base = { kind: kind.value, item: item.value, name: name.value.trim(), cat: kind.value === "expense" ? cat.value : "" };
    if (!base.name) base.name = base.cat || itemName(y, base.item);
    if (entry) Object.assign(entry, base, { amount: n, y, m, date: date.value });
    else if (mode.value === "fixed") {
      data.plans.push({ id: uid(), ...base, day: Number(date.value.slice(8)), start: ym(y, m), end: null, amounts: [{ from: ym(y, m), amount: n }], skip: [], over: {} });
    } else if (mode.value === "split") {
      const count = intOf(periods, "期數");
      if (base.kind !== "expense") throw new Error("分期只用於支出");
      if (count < 2 || count > 60 || n < count) throw new Error("期數需為 2–60，且金額不可小於期數");
      const each = Math.floor(n / count), group = uid();
      for (let k = 0; k < count; k++) {
        const i = ym(y, m) + k;
        data.entries.push({ id: uid(), ...base, group, part: `${k + 1}／${count}`, amount: k ? each : n - each * (count - 1), y: Math.floor(i / 12), m: (i % 12) + 1, date: date.value });
      }
    } else data.entries.push({ id: uid(), ...base, amount: n, y, m, date: date.value });
    await commit(); toast("已存到手機");
  }, entry && h("div", { class: "acts" },
    btn("刪除這筆", async () => { if (!confirm("確定刪除這筆？")) return; data.entries = data.entries.filter((x) => x !== entry); close(); await commit(); }, "danger"),
    entry.group && btn("刪除整組分期", async () => { if (!confirm("確定刪除全部期數？")) return; data.entries = data.entries.filter((x) => x.group !== entry.group); close(); await commit(); }, "danger")));
}

function planForm(r) {
  const p = r.plan, i = ym(r.y, r.m);
  const amount = input("text", r.amount, { inputmode: "numeric" });
  const scope = select([["one", "只改這個月"], ["from", "這個月起都改"]], "one");
  sheet(`每月固定：${p.name}`, [h("p", { class: "hint" }, `${r.y}/${r.m}`), field("金額", amount), field("套用範圍", scope)], async () => {
    const n = intOf(amount, "金額");
    if (scope.value === "one") p.over[i] = n;
    else {
      p.amounts = p.amounts.filter((a) => a.from < i).concat({ from: i, amount: n });
      if (!p.amounts.some((a) => a.from <= p.start)) p.amounts.unshift({ from: p.start, amount: n });
      for (const k of Object.keys(p.over)) if (Number(k) >= i) delete p.over[k];
    }
    await commit();
  }, h("div", { class: "acts" },
    btn("跳過這個月", async () => { p.skip.push(i); close(); await commit(); }),
    btn("這個月起停止", async () => { if (!confirm("這個月起不再出現，之前月份保留。確定？")) return; p.end = i - 1; if (p.end < p.start) data.plans = data.plans.filter((x) => x !== p); close(); await commit(); }, "danger")));
}

function itemDetail(item) {
  const d = $("dlg");
  const draw = () => {
    const rows = monthRows(Y, M).filter((r) => r.kind === item.section && r.item === item.key).sort((a, b) => b.date.localeCompare(a.date));
    const pays = data.payments.filter((p) => p.item === item.key && p.y === Y && p.m === M), paid = sum(pays), total = sum(rows);
    d.replaceChildren(h("div", {}, h("h3", {}, `${item.name}　${Y}/${M}`),
      item.card && card("信用卡提前繳款", null,
        row("明細總和", null, money(total)), row("已提前繳款", null, money(paid)), row("欠款", null, money(total - paid, "out")),
        pays.map((p) => row(p.date, "點一下刪除", money(p.amount), async () => { if (!confirm("刪除這筆繳款紀錄？")) return; data.payments = data.payments.filter((x) => x !== p); await commit(); draw(); })),
        h("div", { class: "acts" }, btn("新增繳款標記", () => {
          const a = input("text", Math.max(total - paid, 0), { inputmode: "numeric" }), dt = input("date", today());
          close(); sheet("繳款標記", [field("金額", a), field("日期", dt)], async () => {
            const n = intOf(a, "金額"); if (n <= 0) throw new Error("金額必須大於 0");
            data.payments.push({ id: uid(), item: item.key, y: Y, m: M, amount: n, date: dt.value }); await commit();
          });
        }))),
      rows.length ? rows.map((r) => row(r.name, [r.date, r.cat, r.part && `分期 ${r.part}`, r.plan && "每月固定"].filter(Boolean).join("・"), money(r.amount),
        () => { close(); r.plan ? planForm(r) : entryForm(r); })) : h("p", { class: "hint" }, "本月沒有明細"),
      h("div", { class: "acts" }, btn("關閉", close), btn("在此項目記帳", () => { close(); entryForm(null, { kind: item.section, item: item.key, y: Y, m: M }); }, "main"))));
  };
  draw(); d.showModal();
}

// ---------- pages ----------
function monthPage() {
  const t = totals(Y, M), rows = monthRows(Y, M);
  const stat = (l, v, c) => h("div", { class: "stat" }, h("small", {}, l), money(v, c));
  return [
    h("div", { class: "card bar" }, btn("‹", () => step(-1), null, { "aria-label": "上個月" }), h("b", {}, `${M} 月`), btn("›", () => step(1), null, { "aria-label": "下個月" })),
    h("div", { class: "grid card" }, stat("收入", t.income, "in"), stat("支出", t.expense, "out"), stat("收支結餘", t.balance), stat("個人淨值", t.net)),
    card("資產", btn("複製上月", async () => {
      const i = ym(Y, M) - 1, py = Math.floor(i / 12), pm = (i % 12) + 1; let n = 0;
      for (const it of itemsOf(Y, "asset")) { const k = `${Y}-${M}-${it.key}`, v = data.assets[`${py}-${pm}-${it.key}`]; if (data.assets[k] == null && v != null) { data.assets[k] = v; n++; } }
      if (n) await commit(); toast(n ? `已帶入 ${n} 項` : "沒有可帶入的金額");
    }), itemsOf(Y, "asset").map((it) => {
      const k = `${Y}-${M}-${it.key}`;
      return row(it.name, null, money(data.assets[k] || 0), () => {
        const a = input("text", data.assets[k], { inputmode: "numeric" });
        sheet(`${it.name}　${Y}/${M}`, field("餘額（空白為 0）", a), async () => { if (a.value.trim() === "") delete data.assets[k]; else data.assets[k] = intOf(a, "餘額"); await commit(); });
      });
    })),
    ...["income", "expense"].map((s) => card(SECTIONS[s], null, itemsOf(Y, s).map((it) => {
      const total = sum(rows.filter((r) => r.kind === s && r.item === it.key));
      const paid = it.card ? sum(data.payments.filter((p) => p.item === it.key && p.y === Y && p.m === M)) : 0;
      return row(it.name, it.card && `信用卡・欠款 ${fmt(total - paid)}`, money(total), () => itemDetail(it));
    }))),
  ];
}
function step(d) {
  const i = ym(Y, M) + d, y = Math.floor(i / 12);
  if (!data.years.includes(y)) return toast(`還沒有 ${y} 年帳本，可在設定新增`);
  Y = y; M = (i % 12) + 1; render();
}
function yearPage() {
  const months = Array.from({ length: 12 }, (_, i) => totals(Y, i + 1));
  const inc = months.reduce((a, t) => a + t.income, 0), exp = months.reduce((a, t) => a + t.expense, 0);
  const cats = {};
  for (let m = 1; m <= 12; m++) for (const r of monthRows(Y, m)) if (r.kind === "expense") cats[r.cat || "未分類"] = (cats[r.cat || "未分類"] || 0) + r.amount;
  return [
    card(`${Y} 年度`, null, row("收入", null, money(inc, "in")), row("支出", null, money(exp, "out")), row("結餘", null, money(inc - exp))),
    card("各月", null, months.map((t, i) => row(`${i + 1} 月`, `收 ${fmt(t.income)}・支 ${fmt(t.expense)}・淨值 ${fmt(t.net)}`, money(t.balance), () => { M = i + 1; view = "month"; render(); }))),
    card("支出類別", null, Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([c, v]) => row(c, exp ? `占 ${(v / exp * 100).toFixed(1)}%` : null, money(v)))),
  ];
}
function searchPage() {
  const box = input("search", query, { placeholder: "名稱、類別或項目" }), out = h("div", {});
  const run = () => {
    query = box.value.trim();
    if (!query) return out.replaceChildren(h("p", { class: "hint" }, "輸入關鍵字開始搜尋"));
    const rows = [];
    for (let m = 1; m <= 12; m++) for (const r of monthRows(Y, m)) if ([r.name, r.cat, itemName(Y, r.item)].join(" ").includes(query)) rows.push(r);
    out.replaceChildren(h("p", { class: "hint" }, `${rows.length} 筆${rows.length > 100 ? "，顯示前 100 筆" : ""}`),
      ...rows.slice(0, 100).map((r) => row(r.name, `${r.y}/${r.m}・${itemName(Y, r.item)}`, money(r.amount, r.kind === "income" ? "in" : "out"), () => (r.plan ? planForm(r) : entryForm(r)))));
  };
  box.addEventListener("input", run); run();
  return [card(`搜尋 ${Y} 年`, null, box, out)];
}
function settingsPage() {
  const url = input("url", cfg.url, { placeholder: "https://script.google.com/macros/s/…/exec" });
  const key = input("text", cfg.key, { autocomplete: "off", spellcheck: "false" });
  const saveCfg = async () => {
    const u = url.value.trim();
    if (u && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u)) throw new Error("網址要是 script.google.com 開頭、/exec 結尾");
    if (key.value.trim().length < 32) throw new Error("備份金鑰至少 32 個字");
    cfg.url = u; cfg.key = key.value.trim(); await store("cfg", cfg);
  };
  const guard = (fn) => async (ev) => { const b = ev.currentTarget; b.disabled = true; try { await fn(); } catch (e) { toast(e.message); } finally { b.disabled = false; } };
  return [
    card("備份到 Google 工作表", null,
      h("p", { class: "hint" }, cfg.lastBackup ? `上次備份：${cfg.lastBackup}${cfg.dirty ? "（之後有新變更）" : ""}` : "尚未備份過"),
      h("div", { class: "acts" }, btn("立即備份", guard(async () => { await saveCfg(); await backup(); }), "main"), btn("從工作表還原", guard(async () => { await saveCfg(); await restore(); }))),
      h("details", {}, h("summary", {}, "連線設定（第一次使用）"),
        h("ol", { class: "hint" }, ["按下面「複製腳本」", "在 Google 雲端硬碟新增試算表 → 擴充功能 → Apps Script", "刪掉原內容、貼上、按儲存", "部署 → 新增部署作業 → 網頁應用程式；執行身分選「我」，存取權選「所有人」", "完成授權，複製 /exec 網址貼到下面"].map((s) => h("li", {}, s))),
        h("div", { class: "acts" }, btn("複製腳本", guard(async () => { await saveCfg(); await navigator.clipboard.writeText(SCRIPT.replace("__KEY__", () => JSON.stringify(cfg.key))); toast("腳本已複製（內含你的金鑰，不要分享）"); }))),
        field("部署網址", url), field("備份金鑰（換手機要用，請另外保存）", key),
        h("div", { class: "acts" }, btn("儲存設定", guard(async () => { await saveCfg(); toast("已儲存"); }))))),
    card("備份到手機檔案", null, h("div", { class: "acts" }, btn("下載備份檔", download), btn("匯入備份檔", pickFile))),
    card("年度帳本", btn("新增下一年", async () => {
      const last = Math.max(...data.years), y = last + 1;
      data.years.push(y);
      data.items.push(...data.items.filter((i) => i.year === last).map((i) => ({ ...i, id: uid(), year: y })));
      Y = y; M = 1; await commit(); toast(`已建立 ${y} 年`);
    }), h("p", { class: "hint" }, "新帳本沿用前一年的項目。")),
    ...Object.entries(SECTIONS).map(([s, label]) => card(`${Y} 年${label}項目`, btn("新增", () => itemForm(s)), itemsOf(Y, s).map((i) => row(i.name, i.card && "信用卡", h("span", { class: "hint" }, "編輯"), () => itemForm(s, i))))),
    card("支出類別", btn("新增", () => catForm()), data.categories.map((c) => row(c, null, h("span", { class: "hint" }, "編輯"), () => catForm(c)))),
  ];
}
function itemForm(section, item) {
  const name = input("text", item?.name, { maxlength: 30, required: true });
  const isCard = input("checkbox", "1"); isCard.checked = !!item?.card;
  sheet(item ? "編輯項目" : "新增項目", [field("名稱", name), section === "expense" && h("label", {}, isCard, " 這是信用卡")], async () => {
    const n = name.value.trim();
    if (!n || itemsOf(Y, section).some((i) => i !== item && i.name === n)) throw new Error("名稱空白或重複");
    if (item) Object.assign(item, { name: n, card: isCard.checked });
    else data.items.push({ id: uid(), year: Y, section, key: uid(), name: n, card: isCard.checked });
    await commit();
  }, item && h("div", { class: "acts" }, btn("刪除", async () => {
    const used = data.entries.some((e) => e.y === Y && e.item === item.key) || data.plans.some((p) => p.item === item.key && (p.end == null || p.end >= ym(Y, 1)) && p.start <= ym(Y, 12))
      || Object.keys(data.assets).some((k) => k.startsWith(`${Y}-`) && k.endsWith(`-${item.key}`)) || data.payments.some((p) => p.y === Y && p.item === item.key);
    if (used) return toast("這個項目今年有資料，不能刪除（可改名）");
    if (!confirm(`刪除「${item.name}」？`)) return;
    data.items = data.items.filter((i) => i !== item); close(); await commit();
  }, "danger")));
}
function catForm(old) {
  const name = input("text", old, { maxlength: 30, required: true });
  sheet(old ? "編輯類別" : "新增類別", field("名稱", name), async () => {
    const n = name.value.trim();
    if (!n || (n !== old && data.categories.includes(n))) throw new Error("名稱空白或重複");
    if (old) { data.categories[data.categories.indexOf(old)] = n; for (const r of [...data.entries, ...data.plans]) if (r.cat === old) r.cat = n; }
    else data.categories.push(n);
    await commit();
  }, old && h("div", { class: "acts" }, btn("刪除", async () => {
    if (!confirm(`刪除類別「${old}」？明細會保留並改為未分類。`)) return;
    data.categories = data.categories.filter((c) => c !== old); for (const r of [...data.entries, ...data.plans]) if (r.cat === old) r.cat = ""; close(); await commit();
  }, "danger")));
}

// ---------- backup / restore ----------
function check(d) {
  const ok = d && d.v === 1 && ["years", "items", "categories", "entries", "plans", "payments"].every((k) => Array.isArray(d[k])) && d.years.length && d.years.every(Number.isInteger)
    && d.assets && typeof d.assets === "object" && d.entries.every((e) => Number.isFinite(e.amount) && Number.isInteger(e.y) && Number.isInteger(e.m))
    && d.plans.every((p) => Array.isArray(p.amounts) && p.amounts.length && Array.isArray(p.skip) && p.over) && d.payments.every((p) => Number.isFinite(p.amount));
  if (!ok) throw new Error("備份內容格式不正確，沒有更動手機資料");
  return d;
}
function tables() {
  const entries = [["掛帳年", "掛帳月", "交易日期", "類型", "項目", "名稱", "類別", "金額", "備註"]];
  for (const y of [...data.years].sort()) for (let m = 1; m <= 12; m++) for (const r of monthRows(y, m))
    entries.push([y, m, r.date, SECTIONS[r.kind], itemName(y, r.item), r.name, r.cat || "", r.amount, r.plan ? "每月固定" : r.part ? `分期 ${r.part}` : ""]);
  const assets = [["年", "月", "項目", "餘額"]];
  for (const [k, v] of Object.entries(data.assets)) { const [y, m, key] = k.split("-"); assets.push([Number(y), Number(m), itemName(Number(y), key), v]); }
  return { 明細: entries, 資產: assets };
}
async function call(body) {
  if (!cfg.url) throw new Error("請先完成連線設定");
  if (!navigator.onLine) throw new Error("目前沒有網路，資料仍安全存在手機");
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    // text/plain keeps this a "simple" request, which Apps Script accepts cross-origin.
    const res = await fetch(cfg.url, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ ...body, key: cfg.key }), signal: ctrl.signal });
    const out = await res.json();
    if (!out.ok) throw new Error(out.error || "工作表回報失敗");
    return out;
  } catch (e) {
    if (e.name === "AbortError" || e instanceof TypeError || e instanceof SyntaxError) throw new Error("連不到工作表，請檢查網址、部署存取權與網路");
    throw e;
  } finally { clearTimeout(timer); }
}
async function backup() {
  toast("上傳中…");
  const sent = JSON.stringify(data);
  const out = await call({ action: "backup", data: sent, tables: tables() });
  if (out.length !== sent.length) throw new Error("上傳內容不完整，請再試一次");
  cfg.lastBackup = new Date().toLocaleString("zh-TW", { hour12: false }); cfg.dirty = JSON.stringify(data) !== sent; await store("cfg", cfg);
  render(); toast("已備份到工作表");
}
async function replaceData(next, from) {
  check(next);
  if (!confirm(`用${from}覆蓋手機資料？\n內容：${next.entries.length} 筆明細。目前手機有 ${data.entries.length} 筆。`)) return;
  await store("before-restore", data);
  data = next; Y = data.years.includes(Y) ? Y : Math.max(...data.years); await commit(); toast("還原完成");
}
async function restore() {
  toast("下載中…");
  const out = await call({ action: "restore" });
  await replaceData(JSON.parse(out.data), `工作表備份（${out.time}）`);
}
function download() {
  const a = h("a", { href: URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" })), download: `ledger-backup-${today()}.json` });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function pickFile() {
  const f = input("file", "", { accept: ".json,application/json" });
  f.onchange = async () => { try { await replaceData(JSON.parse(await f.files[0].text()), "備份檔"); } catch (e) { toast(e instanceof SyntaxError ? "這不是備份檔" : e.message); } };
  f.click();
}

// ---------- shell ----------
function render() {
  const pages = { month: ["帳本", monthPage], year: ["年度", yearPage], search: ["搜尋", searchPage], settings: ["設定", settingsPage] };
  const open = document.querySelector("#main details")?.open;
  const yearSel = select([...data.years].sort().map((y) => [y, `${y} 年`]), Y, { "aria-label": "年度", onchange: (e) => { Y = Number(e.target.value); render(); } });
  $("top").replaceChildren(h("div", { class: "bar" }, h("b", {}, "帳務管理"), h("div", { class: "tools" }, yearSel, btn("＋記帳", () => entryForm(), "add"))));
  $("main").replaceChildren(...pages[view][1]());
  if (open && $("main").querySelector("details")) $("main").querySelector("details").open = true;
  $("nav").replaceChildren(...Object.entries(pages).map(([k, [t]]) => btn(t, () => { view = k; render(); scrollTo(0, 0); }, view === k ? "on" : "")));
}

const SCRIPT = `// 帳務管理：備份接收腳本。裡面有你的金鑰，請勿分享。
const KEY = __KEY__;
const KEEP = 10;      // 保留最近幾次備份
const CHUNK = 45000;  // 單一儲存格上限是 50000 字

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.key !== KEY) return reply({ ok: false, error: "金鑰不符" });
    lock.waitLock(30000);
    const book = SpreadsheetApp.getActiveSpreadsheet();
    const log = book.getSheetByName("備份") || book.insertSheet("備份");
    if (req.action === "backup") {
      JSON.parse(req.data);
      const row = [new Date().toISOString(), req.data.length];
      for (let i = 0; i < req.data.length; i += CHUNK) row.push("~" + req.data.slice(i, i + CHUNK));
      if (row.length > log.getMaxColumns()) log.insertColumnsAfter(log.getMaxColumns(), row.length - log.getMaxColumns());
      log.appendRow(row);
      while (log.getLastRow() > KEEP) log.deleteRow(1);
      Object.keys(req.tables).forEach(function (name) { write(book, name, req.tables[name]); });
      return reply({ ok: true, length: req.data.length });
    }
    if (req.action === "restore") {
      const last = log.getLastRow();
      if (!last) return reply({ ok: false, error: "工作表還沒有任何備份" });
      const row = log.getRange(last, 1, 1, log.getLastColumn()).getValues()[0];
      const data = row.slice(2).map(function (c) { return String(c).slice(1); }).join("");
      if (data.length !== Number(row[1])) return reply({ ok: false, error: "備份內容不完整" });
      return reply({ ok: true, data: data, time: row[0] instanceof Date ? row[0].toISOString() : String(row[0]) });
    }
    return reply({ ok: false, error: "未知操作" });
  } catch (err) {
    return reply({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}
function write(book, name, rows) {
  if (name !== "明細" && name !== "資產") return;
  const sheet = book.getSheetByName(name) || book.insertSheet(name);
  sheet.clearContents();
  // 開頭是 = + - @ 的文字加上單引號，避免被當成公式
  const safe = rows.map(function (r) { return r.map(function (v) { return typeof v === "string" && /^[=+\\-@]/.test(v) ? "'" + v : v; }); });
  if (safe.length > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), safe.length - sheet.getMaxRows());
  sheet.getRange(1, 1, safe.length, safe[0].length).setValues(safe);
}
function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
`;

(async () => {
  try {
    data = (await load("data")) || freshData();
    cfg = { ...cfg, ...(await load("cfg")) };
    if (!cfg.key) cfg.key = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await store("data", data); await store("cfg", cfg);
    if (!data.years.includes(Y)) Y = Math.max(...data.years);
    render();
    entryForm(); // open straight into quick entry
    // Coming back after a minute or more also starts at quick entry.
    let hiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt > 60000 && !$("dlg").open) entryForm();
    });
    navigator.storage?.persist?.();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
  } catch (e) {
    $("main").textContent = "無法讀取手機儲存空間（請不要使用私密瀏覽）：" + e.message;
  }
})();
