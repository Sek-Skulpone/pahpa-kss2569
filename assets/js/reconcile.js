// กระทบยอด: เทียบ statement ธนาคาร (+ สลิปที่รวบรวมมาเอง) กับรายการในระบบ
// เพื่อหา "เงินเข้าแต่ไม่มีผู้แจ้ง" และ "แจ้งแล้วแต่ไม่พบเงินเข้า"
// ทุกอย่างทำในเบราว์เซอร์ ไฟล์ statement/สลิปไม่ถูกอัปโหลดขึ้นเซิร์ฟเวอร์
import { db, doc, setDoc, writeBatch, serverTimestamp, Timestamp } from "./firebase.js?v=25";
import { $, $$, baht, escapeHtml, genCode, toast, readSlipQR, STATUS_LABEL, TYPE_LABEL } from "./common.js?v=25";
import { NAME_PREFIXES } from "./config.js?v=25";
import { payGroup } from "./ledger.js?v=25";

const XLSX_URL = "https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs";
const PDFJS_URL = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.min.mjs";
const PDFJS_WORKER = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs";
const TESSERACT_URL = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";

const st = {
  rows: [],          // รายการจาก statement {key, date, hasTime, amount, balance, desc, dir: in|out|?, exclude}
  files: "",
  outCount: 0,
  slips: [],         // สลิปที่อัปโหลด {id, name, url, ref, amount, date, dupOf, dupSlip, status}
  windowDays: 3,
  links: new Map(),  // จับคู่เอง: rowKey -> itemId
  blocked: new Set(),// ยกเลิกคู่: `${rowKey}|${itemId}`
  res: null,
};
let ctx = null;

// ======================= helpers =======================
const pad = (n) => String(n).padStart(2, "0");
const cents = (v) => Math.round(Number(v) * 100);
const fmtKey = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`;
const fmtDT = (d, hasTime = true) => !d ? "—" : d.toLocaleString("th-TH", hasTime
  ? { day: "numeric", month: "short", year: "2-digit", hour: "2-digit", minute: "2-digit" }
  : { day: "numeric", month: "short", year: "2-digit" });
const toLocalInput = (d) => d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}` : "";

function money(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return v;
  const s = String(v).trim();
  if (!s) return null;
  const neg = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  const n = parseFloat(s.replace(/[^\d.]/g, ""));
  if (isNaN(n)) return null;
  return neg ? -n : n;
}

const MONTHS = [
  ["มกราคม", "มค", "jan"], ["กุมภาพันธ์", "กพ", "feb"], ["มีนาคม", "มีค", "mar"], ["เมษายน", "เมย", "apr"],
  ["พฤษภาคม", "พค", "may"], ["มิถุนายน", "มิย", "jun"], ["กรกฎาคม", "กค", "jul"], ["สิงหาคม", "สค", "aug"],
  ["กันยายน", "กย", "sep"], ["ตุลาคม", "ตค", "oct"], ["พฤศจิกายน", "พย", "nov"], ["ธันวาคม", "ธค", "dec"],
];
const MONTH_RE = new RegExp(
  `(\\d{1,2})\\s*(${MONTHS.map((m) => m[0]).join("|")}|${MONTHS.map((m) => m[1].split("").join("\\.?")).join("|")}|${MONTHS.map((m) => m[2]).join("|")})[a-z]*\\.?\\s*(\\d{2,4})`, "i");
function monthIndex(s) {
  const k = s.replace(/[.\s]/g, "").toLowerCase();
  return MONTHS.findIndex((m) => m[0] === k || m[1] === k || k.startsWith(m[2]));
}
function normYear(y) {
  y = +y;
  if (y < 100) return y >= 50 ? 2500 + y - 543 : 2000 + y; // 69 = พ.ศ. 2569, 26 = ค.ศ. 2026
  if (y > 2400) return y - 543;
  return y;
}
function mkDate(y, m, d) {
  y = normYear(y); m = +m; d = +d;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31 && y > 2000 && y < 2100)) return null;
  return new Date(y, m - 1, d);
}
/** หาวันที่ในข้อความ คืน {date, index, end} ของตำแหน่งแรกที่พบ */
function findDate(s) {
  const found = [];
  let m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) found.push({ date: mkDate(m[1], m[2], m[3]), index: m.index, end: m.index + m[0].length });
  m = s.match(/(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})(?!\d)/);
  if (m) found.push({ date: mkDate(m[3], m[2], m[1]), index: m.index, end: m.index + m[0].length }); // วัน/เดือน/ปี
  m = s.match(MONTH_RE);
  if (m) { const mi = monthIndex(m[2]); if (mi >= 0) found.push({ date: mkDate(m[3], mi + 1, m[1]), index: m.index, end: m.index + m[0].length }); }
  return found.filter((f) => f.date).sort((a, b) => a.index - b.index)[0] || null;
}
const TIME_RE = /(?:^|[^\d])([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?/;
const TIME_TH_RE = /(?:^|[^\d])([01]?\d|2[0-3])\.([0-5]\d)\s*น\./;
function findTime(s) {
  const m = String(s ?? "").match(TIME_RE) || String(s ?? "").match(TIME_TH_RE);
  return m ? [+m[1], +m[2], +(m[3] || 0)] : null;
}
function withTime(d, t) {
  if (!d) return null;
  const x = new Date(d);
  if (t) x.setHours(t[0], t[1], t[2] || 0, 0);
  return x;
}
function timeFromCell(v) {
  if (v instanceof Date) return [v.getHours(), v.getMinutes(), v.getSeconds()];
  if (typeof v === "number" && v >= 0 && v < 1) { const s = Math.round(v * 86400); return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60]; }
  return findTime(v);
}
/** แปลงช่องวันที่ (Date / เลข serial ของ Excel / ข้อความ) → {date, hasTime} */
function parseDateCell(v, timeV) {
  let d = null, t = timeV != null && timeV !== "" ? timeFromCell(timeV) : null;
  if (v instanceof Date) {
    d = new Date(v);
    if (!t && (d.getHours() || d.getMinutes())) t = [d.getHours(), d.getMinutes(), d.getSeconds()];
  } else if (typeof v === "number" && v > 20000 && v < 80000) {
    const u = new Date(Math.round((v - 25569) * 864e5));
    d = new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
    const frac = v % 1;
    if (!t && frac) t = timeFromCell(frac);
  } else {
    const f = findDate(String(v ?? ""));
    if (!f) return null;
    d = f.date;
    t ||= findTime(String(v).slice(f.end));
  }
  return { date: withTime(d, t), hasTime: !!t };
}

const CREDIT_RE = /รับโอน|เงินเข้า|ฝาก|โอนเข้า|รับเงิน|deposit|transfer\s*in|credit|incoming|\bcr\b/i;
const DEBIT_RE = /ถอน|โอนออก|โอนเงินไป|จ่าย|ชำระ|ค่าธรรมเนียม|withdraw|debit|payment|outgoing|\bdr\b/i;
function kwDir(s) {
  const c = CREDIT_RE.test(s), d = DEBIT_RE.test(s);
  return c && !d ? "in" : d && !c ? "out" : "?";
}
/** ทิศทางที่ยังไม่รู้ → เดาจากยอดคงเหลือของบรรทัดข้างเคียง */
function inferDir(rows) {
  const near = (a, b) => Math.abs(a - b) < 0.005;
  rows.forEach((r, i) => {
    if (r.dir !== "?" || r.balance == null) return;
    for (const p of [rows[i - 1], rows[i + 1]]) {
      if (p?.balance == null) continue;
      if (near(p.balance + r.amount, r.balance)) { r.dir = "in"; return; }
      if (near(p.balance - r.amount, r.balance)) { r.dir = "out"; return; }
    }
  });
}
function assignKeys(rows) {
  const seen = {};
  rows.forEach((r) => {
    const b = `${r.date ? fmtKey(r.date) : "nodate"}|${r.amount.toFixed(2)}`;
    seen[b] = (seen[b] || 0) + 1;
    r.key = `${b}|${seen[b]}`;
  });
}

// ======================= อ่าน statement =======================
const MONEY_RE = /-?\d{1,3}(?:,\d{3})+\.\d{2}(?!\d)|-?\d+\.\d{2}(?!\d)/g;

/** ข้อความทีละบรรทัด (จาก PDF / วางข้อความ) */
function parseLines(lines) {
  const out = [];
  for (const raw of lines) {
    const line = String(raw).replace(/\s+/g, " ").trim();
    const f = findDate(line);
    if (!f) continue;
    let rest = line.slice(f.end);
    const t = findTime(rest);
    rest = rest.replace(new RegExp(TIME_RE.source, "g"), " ").replace(new RegExp(TIME_TH_RE.source, "g"), " ");
    const nums = [...rest.matchAll(MONEY_RE)].map((m) => money(m[0]));
    if (!nums.length || !nums[0]) continue;
    let dir = kwDir(line);
    if (nums[0] < 0) dir = "out";
    out.push({
      date: withTime(f.date, t), hasTime: !!t, amount: Math.abs(nums[0]),
      balance: nums.length >= 2 ? nums[nums.length - 1] : null,
      desc: rest.replace(MONEY_RE, " ").replace(/\s+/g, " ").trim().slice(0, 120), dir,
    });
  }
  return out;
}

const HEAD = [ // ลำดับสำคัญ: วันที่ก่อน แล้วคงเหลือ/ฝาก/ถอน ก่อน "จำนวนเงิน"
  ["date", /วันที่|date/i],
  ["balance", /คงเหลือ|balance/i],
  ["credit", /ฝาก|เงินเข้า|รับเงิน|รับโอน|deposit|credit|^cr\.?$|money\s*in/i],
  ["debit", /ถอน|เงินออก|จ่าย|withdraw|debit|^dr\.?$|money\s*out/i],
  ["time", /เวลา|time/i],
  ["amount", /จำนวน|amount|ยอดเงิน/i],
  ["type", /ประเภท|type|รหัสรายการ|code/i],
  ["desc", /รายการ|รายละเอียด|description|detail|ช่องทาง|channel|หมายเหตุ|remark|ผู้โอน|ชื่อ/i],
];
function mapHeader(row) {
  const c = {};
  row.forEach((cell, i) => {
    const h = String(cell ?? "").trim();
    if (!h || h.length > 40) return;
    for (const [k, re] of HEAD) if (c[k] == null && re.test(h)) { c[k] = i; break; }
  });
  return c;
}
/** ตาราง (Excel / CSV) */
function parseTable(rows) {
  let hi = -1, c = null;
  for (let i = 0; i < Math.min(rows.length, 60); i++) {
    const m = mapHeader(rows[i]);
    if (m.date != null && (m.credit != null || m.amount != null)) { hi = i; c = m; break; }
  }
  if (hi < 0) return parseLines(rows.map((r) => r.join(" ")));
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const dv = r[c.date];
    if (dv == null || dv === "") continue;
    const p = parseDateCell(dv, c.time != null && c.time !== c.date ? r[c.time] : null);
    if (!p?.date) continue;
    let amount = null, dir = "?";
    if (c.credit != null) { const v = money(r[c.credit]); if (v) { amount = Math.abs(v); dir = "in"; } }
    if (amount == null && c.debit != null) { const v = money(r[c.debit]); if (v) { amount = Math.abs(v); dir = "out"; } }
    if (amount == null && c.amount != null) { const v = money(r[c.amount]); if (v) { amount = Math.abs(v); dir = v < 0 ? "out" : "?"; } }
    if (amount == null) continue;
    const desc = [c.type, c.desc].filter((i) => i != null).map((i) => String(r[i] ?? "")).join(" ").replace(/\s+/g, " ").trim();
    if (dir === "?") dir = kwDir(desc);
    out.push({ ...p, amount, balance: c.balance != null ? money(r[c.balance]) : null, desc: desc.slice(0, 120), dir });
  }
  return out;
}

function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { return new TextDecoder("windows-874").decode(buf); }
}
async function pdfLines(buf) {
  const pdfjs = await import(PDFJS_URL);
  pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
  const task = pdfjs.getDocument({ data: buf });
  task.onPassword = (update, reason) => {
    const p = prompt(reason === 2 ? "รหัสผ่านไม่ถูกต้อง ลองอีกครั้ง" : "ไฟล์ PDF นี้มีรหัสผ่าน (ธนาคารมักใช้วันเกิด หรือเลขบัตรประชาชน) กรุณากรอก");
    if (p == null) task.destroy(); else update(p);
  };
  const pdf = await task.promise;
  const lines = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const items = (await (await pdf.getPage(n)).getTextContent()).items.filter((i) => i.str?.trim());
    items.sort((a, b) => b.transform[5] - a.transform[5] || a.transform[4] - b.transform[4]);
    let cur = [], y = null;
    const flush = () => cur.length && lines.push(cur.sort((a, b) => a.transform[4] - b.transform[4]).map((i) => i.str).join(" "));
    for (const it of items) {
      if (y != null && Math.abs(it.transform[5] - y) > 3) { flush(); cur = []; }
      if (!cur.length) y = it.transform[5];
      cur.push(it);
    }
    flush();
  }
  return lines;
}
async function parseFile(file) {
  const name = file.name.toLowerCase();
  const buf = await file.arrayBuffer();
  if (name.endsWith(".pdf")) return parseLines(await pdfLines(buf));
  if (name.endsWith(".txt")) return parsePasted(decodeText(buf));
  const XLSX = await import(XLSX_URL);
  const wb = name.endsWith(".csv")
    ? XLSX.read(decodeText(buf), { type: "string", raw: true })
    : XLSX.read(buf, { type: "array", cellDates: true });
  return wb.SheetNames.flatMap((sn) => parseTable(XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: "" })));
}
function parsePasted(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  return lines.some((l) => l.includes("\t")) ? parseTable(lines.map((l) => l.split("\t"))) : parseLines(lines);
}
function setRows(all, label) {
  inferDir(all);
  const rows = all.filter((r) => r.dir !== "out");
  st.outCount = all.length - rows.length;
  rows.sort((a, b) => (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0));
  assignKeys(rows);
  st.rows = rows;
  st.files = label;
  st.links.clear(); st.blocked.clear();
  if (!rows.length) toast("อ่านไม่พบรายการเงินเข้า — ลองไฟล์รูปแบบอื่น หรือคัดลอกตารางมาวาง", "err");
  else toast(`อ่านได้ ${rows.length} รายการเงินเข้า`, "ok");
  run();
}

// ======================= สลิป =======================
function loadScript(src) {
  return new Promise((ok, err) => { const s = document.createElement("script"); s.src = src; s.onload = ok; s.onerror = err; document.head.append(s); });
}
let ocrWorker = null;
async function ocr(file) {
  if (!window.Tesseract) await loadScript(TESSERACT_URL);
  ocrWorker ??= await window.Tesseract.createWorker(["tha", "eng"]);
  const { data } = await ocrWorker.recognize(file);
  return data.text.replace(/(?<=[฀-๿])[ \t]+(?=[฀-๿])/g, "");
}
function slipAmount(t) {
  const m = t.match(/(?:จำนวน(?:เงิน)?|amount)[^\d\n]{0,20}([\d,]+\.\d{2})/i) || t.match(/([\d,]+\.\d{2})\s*(?:บาท|thb|baht)/i);
  if (m) return money(m[1]);
  const all = [...t.matchAll(/\d{1,3}(?:,\d{3})*\.\d{2}(?!\d)/g)].map((x) => money(x[0])).filter((v) => v > 0);
  return all[0] ?? null;
}
async function addSlips(files) {
  const list = [...files].map((f) => ({ id: crypto.randomUUID(), file: f, name: f.name, url: URL.createObjectURL(f), status: "รอคิว…", amount: null, date: null, ref: "" }));
  st.slips.push(...list);
  drawSlips();
  for (const s of list) {
    try {
      s.status = "อ่าน QR…"; drawSlips();
      s.ref = (await readSlipQR(s.file))?.ref || "";
      if (s.ref) {
        const o = ctx.orders.find((x) => x.slipRef === s.ref);
        if (o) s.dupOf = o.code;
        if (st.slips.some((x) => x !== s && x.ref === s.ref && st.slips.indexOf(x) < st.slips.indexOf(s))) s.dupSlip = true;
      }
      s.status = "อ่านยอดเงิน…"; drawSlips();
      const text = await ocr(s.file);
      s.amount = slipAmount(text);
      const f = findDate(text);
      s.date = f ? withTime(f.date, findTime(text.slice(f.end)) || findTime(text)) : null;
      s.status = s.amount ? "" : "อ่านยอดไม่ได้ — กรอกเอง";
    } catch (e) {
      console.warn("slip", e);
      s.status = "อ่านไม่สำเร็จ — กรอกเอง";
    }
    drawSlips();
  }
  run();
}

// ======================= จับคู่ =======================
const orderAmount = (o) => Number(o.total ?? o.amount) || 0;
const itemLabel = (it) => it.kind === "order"
  ? `${it.o.code} · ${it.o.fullName}${it.o.type !== "donation" ? ` (${TYPE_LABEL[it.o.type]})` : ""}`
  : `สลิป: ${it.s.name}`;

function poolItems() {
  const items = [];
  ctx.orders.forEach((o) => {
    if (o.status === "rejected" || payGroup(o) !== "transfer") return;
    items.push({ kind: "order", id: o.id, o, amount: orderAmount(o), time: o.createdAt?.toDate?.() || null });
  });
  st.slips.forEach((s) => {
    if (s.ref && !s.savedAs) s.dupOf = ctx.orders.find((o) => o.slipRef === s.ref)?.code || s.dupOf;
    if (s.dupOf || s.dupSlip || s.savedAs || !(s.amount > 0)) return;
    items.push({ kind: "slip", id: s.id, s, amount: s.amount, time: s.date });
  });
  return items;
}

function run() {
  if (!ctx || !st.rows.length) { st.res = null; drawResults(); return; }
  const W = st.windowDays * 864e5;
  const rows = st.rows.filter((r) => !r.exclude);
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const items = poolItems();
  const byId = new Map(items.map((it) => [it.id, it]));
  const match = new Map(); // rowKey -> item
  const used = new Set();
  const link = (k, it) => { match.set(k, it); used.add(it); };

  // 1) รายการที่เคยผูกกับ statement แล้ว (stmtKey)
  items.forEach((it) => { const k = it.o?.stmtKey; if (k && byKey.has(k) && !match.has(k)) link(k, it); });
  // 2) จับคู่เอง
  st.links.forEach((id, k) => { const it = byId.get(id); if (it && byKey.has(k) && !match.has(k) && !used.has(it)) link(k, it); });
  // 3) อัตโนมัติ: ยอดเท่ากัน + เวลาใกล้กันที่สุด
  const pairs = [];
  for (const r of rows) {
    if (match.has(r.key)) continue;
    for (const it of items) {
      if (used.has(it) || cents(it.amount) !== cents(r.amount) || st.blocked.has(`${r.key}|${it.id}`)) continue;
      let dt = W * 0.999;
      if (it.time && r.date) { dt = Math.abs(it.time - r.date); if (dt > W) continue; }
      pairs.push([dt, r, it]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [, r, it] of pairs) if (!match.has(r.key) && !used.has(it)) link(r.key, it);

  const dated = rows.filter((r) => r.date).map((r) => r.date.getTime());
  const lo = Math.min(...dated) - 864e5, hi = Math.max(...dated) + 2 * 864e5;
  st.res = {
    rows, match, items,
    matched: rows.filter((r) => match.has(r.key)),
    unreported: rows.filter((r) => !match.has(r.key)),
    missing: items.filter((it) => !used.has(it) && (!it.time || !dated.length || (it.time >= lo && it.time <= hi))),
    unused: items.filter((it) => !used.has(it)),
  };
  drawResults();
}

// ======================= บันทึก =======================
function manualOrder(row, info = {}, slip = null) {
  const code = genCode("DN");
  const first = (info.first || "").trim(), last = (info.last || "").trim(), prefix = info.prefix || "";
  const named = !!(first || last);
  return [code, {
    code, type: "donation", status: "verified", source: "manual", payMethod: "โอนเงิน",
    prefix, firstName: first, lastName: last,
    fullName: named ? `${prefix === "อื่นๆ" ? "" : prefix}${first} ${last}`.trim() : "ผู้ไม่ประสงค์ออกนาม",
    position: (info.position || "").trim(), workplace: (info.workplace || "").trim(),
    phone: (info.phone || "").trim(), address: "", delivery: null,
    note: (info.note || `เงินเข้าจาก statement ${fmtDT(row.date, row.hasTime)}${row.desc ? " · " + row.desc : ""}`).slice(0, 300),
    amount: row.amount, subtotal: row.amount, shipping: 0, total: row.amount,
    showName: named && info.show !== false, allowPublish: false,
    hasSlip: !!slip, hasPhoto: false, slipRef: slip?.ref || "", slipRaw: "",
    inBook: false, stmtKey: row.key,
    createdAt: row.date ? Timestamp.fromDate(row.date) : serverTimestamp(),
    statusAt: serverTimestamp(), statusBy: ctx.statusBy(),
  }];
}

function openSaveForm(row, slip = null) {
  ctx.openModal(`
    <h2>บันทึกเงินเข้าเป็นผู้ร่วมทำบุญ</h2>
    <p class="hint" style="margin-top:0">${fmtDT(row.date, row.hasTime)} · <strong>${baht(row.amount)} บาท</strong>${row.desc ? " · " + escapeHtml(row.desc) : ""}</p>
    <p class="hint">ไม่ทราบชื่อผู้โอน เว้นว่างไว้ได้ จะบันทึกเป็น "ผู้ไม่ประสงค์ออกนาม"</p>
    <div class="row-3">
      <div><label for="rs-prefix">คำนำหน้า</label><select id="rs-prefix">${NAME_PREFIXES.map((p) => `<option>${p}</option>`).join("")}</select></div>
      <div><label for="rs-first">ชื่อ</label><input id="rs-first" type="text"></div>
      <div><label for="rs-last">นามสกุล</label><input id="rs-last" type="text"></div>
    </div>
    <div class="row">
      <div><label for="rs-position">ตำแหน่ง</label><input id="rs-position" type="text"></div>
      <div><label for="rs-workplace">หน่วยงาน</label><input id="rs-workplace" type="text"></div>
    </div>
    <label for="rs-phone">เบอร์โทร <span class="opt">(ไม่บังคับ)</span></label><input id="rs-phone" type="tel" inputmode="tel">
    <label class="switch"><input type="checkbox" id="rs-show" checked> แสดงในหน้ารายนามผู้ร่วมทำบุญ (เมื่อมีชื่อ)</label>
    <div class="actions"><button class="btn btn-primary btn-block" id="rs-save">💾 บันทึก</button></div>`);
  $("#rs-save").onclick = async () => {
    const [code, o] = manualOrder(row, {
      prefix: $("#rs-prefix").value, first: $("#rs-first").value, last: $("#rs-last").value,
      position: $("#rs-position").value, workplace: $("#rs-workplace").value, phone: $("#rs-phone").value,
      show: $("#rs-show").checked,
    }, slip);
    $("#rs-save").disabled = true;
    try {
      await setDoc(doc(db, "orders", code), o);
      await ctx.syncPublicDonor({ ...o, id: code });
      if (slip) { slip.savedAs = code; drawSlips(); }
      toast(`บันทึกแล้ว ${baht(row.amount)} บาท`, "ok");
      ctx.closeModal();
    } catch (e) {
      toast("บันทึกไม่สำเร็จ: " + e.message, "err");
      $("#rs-save").disabled = false;
    }
  };
}

async function saveAllUnreported() {
  const list = st.res?.unreported || [];
  if (!list.length) return;
  const sum = list.reduce((a, r) => a + r.amount, 0);
  if (!confirm(`บันทึกเงินเข้าที่ไม่มีผู้แจ้ง ${list.length} รายการ รวม ${baht(sum)} บาท เป็น "ผู้ไม่ประสงค์ออกนาม" ทั้งหมด?`)) return;
  try {
    for (let i = 0; i < list.length; i += 400) {
      const b = writeBatch(db);
      list.slice(i, i + 400).forEach((r) => { const [code, o] = manualOrder(r); b.set(doc(db, "orders", code), o); });
      await b.commit();
    }
    toast(`บันทึกแล้ว ${list.length} รายการ`, "ok");
  } catch (e) {
    toast("ไม่สำเร็จ: " + e.message, "err");
  }
}

async function confirmMatched() {
  const list = (st.res?.matched || []).map((r) => [r, st.res.match.get(r.key)]).filter(([, it]) => it.kind === "order" && it.o.status === "pending");
  if (!list.length) return toast("ไม่มีรายการรอตรวจที่จับคู่ได้");
  if (!confirm(`ยืนยัน "ชำระแล้ว" ${list.length} รายการ ที่ยอดตรงกับ statement?`)) return;
  try {
    for (let i = 0; i < list.length; i += 400) {
      const b = writeBatch(db);
      list.slice(i, i + 400).forEach(([r, it]) => b.update(doc(db, "orders", it.o.id), {
        status: "verified", statusAt: serverTimestamp(), statusBy: ctx.statusBy(), stmtKey: r.key,
      }));
      await b.commit();
    }
    await Promise.all(list.filter(([, it]) => it.o.type === "donation").map(([, it]) => ctx.syncPublicDonor({ ...it.o, status: "verified" })));
    toast(`ยืนยันแล้ว ${list.length} รายการ`, "ok");
  } catch (e) {
    toast("ไม่สำเร็จ: " + e.message, "err");
  }
}

function exportCsv() {
  const r = st.res;
  if (!r) return;
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [["ผลตรวจ", "วันที่-เวลา (statement)", "ยอดเงิน", "รายละเอียด statement", "รายการในระบบ / สลิป", "สถานะในระบบ"].map(esc).join(",")];
  r.rows.forEach((row) => {
    const it = r.match.get(row.key);
    lines.push([it ? "จับคู่ได้" : "ไม่มีผู้แจ้ง", fmtDT(row.date, row.hasTime), row.amount, row.desc, it ? itemLabel(it) : "", it?.o ? STATUS_LABEL[it.o.status] : ""].map(esc).join(","));
  });
  r.missing.forEach((it) => lines.push(["แจ้งแล้วแต่ไม่พบเงินเข้า", fmtDT(it.time), it.amount, "", itemLabel(it), it.o ? STATUS_LABEL[it.o.status] : ""].map(esc).join(",")));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  a.download = `กระทบยอด-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

// ======================= UI =======================
export function renderReconcile(box, context) {
  ctx = context;
  if (!box.dataset.ready) {
    box.dataset.ready = "1";
    box.innerHTML = `
      <div class="card">
        <h2>1) Statement ธนาคาร</h2>
        <p class="hint" style="margin-top:0">รองรับ PDF / Excel / CSV จากแอปธนาคาร หรือคัดลอกตารางมาวาง · ไฟล์ถูกอ่านในเครื่องนี้เท่านั้น ไม่อัปโหลดขึ้นระบบ</p>
        <input type="file" id="rc-file" accept=".pdf,.csv,.xlsx,.xls,.txt" multiple>
        <details style="margin-top:8px"><summary class="hint">หรือวางข้อความ / ตารางจาก statement</summary>
          <textarea id="rc-paste" rows="5" placeholder="วางรายการที่นี่ (แต่ละบรรทัดต้องมีวันที่ และยอดเงิน เช่น 09/12/2569 10:15 รับโอน 500.00 12,500.00)"></textarea>
          <button class="btn btn-sm btn-outline" id="rc-paste-go" style="margin-top:6px">อ่านข้อความ</button>
        </details>
        <div id="rc-stmt" style="margin-top:8px"></div>
      </div>
      <div class="card">
        <h2>2) สลิปที่รวบรวมเอง <span class="hint" style="font-size:.85rem">(ไม่บังคับ)</span></h2>
        <p class="hint" style="margin-top:0">เช่น สลิปจาก LINE / Google Form ที่ยังไม่ได้ลงระบบ — ระบบอ่าน QR เพื่อเช็กซ้ำ และอ่านยอดเงินจากรูป (ตรวจ/แก้ยอดได้)</p>
        <input type="file" id="rc-slips" accept="image/*" multiple>
        <div id="rc-slip-list" style="margin-top:8px"></div>
      </div>
      <div class="toolbar">
        <label for="rc-window" style="margin:0">จับคู่เมื่อเวลาห่างกันไม่เกิน</label>
        <select id="rc-window"><option value="1">1 วัน</option><option value="3" selected>3 วัน</option><option value="7">7 วัน</option><option value="30">30 วัน</option></select>
        <button class="btn btn-sm btn-outline" id="rc-csv">⬇️ Excel (CSV)</button>
        <button class="btn btn-sm btn-outline" id="rc-clear">ล้างข้อมูล</button>
      </div>
      <div id="rc-res"></div>`;
    $("#rc-file").onchange = async (e) => {
      const files = [...e.target.files];
      if (!files.length) return;
      $("#rc-stmt").innerHTML = `<div class="spinner dark"></div>`;
      try {
        const all = (await Promise.all(files.map(parseFile))).flat();
        setRows(all, files.map((f) => f.name).join(", "));
      } catch (err) {
        console.error(err);
        toast("อ่านไฟล์ไม่สำเร็จ: " + err.message, "err");
      }
      drawStmt();
      e.target.value = "";
    };
    $("#rc-paste-go").onclick = () => { setRows(parsePasted($("#rc-paste").value), "ข้อความที่วาง"); drawStmt(); };
    $("#rc-slips").onchange = (e) => { addSlips(e.target.files); e.target.value = ""; };
    $("#rc-window").onchange = (e) => { st.windowDays = +e.target.value; run(); };
    $("#rc-csv").onclick = exportCsv;
    $("#rc-clear").onclick = () => {
      st.slips.forEach((s) => URL.revokeObjectURL(s.url));
      Object.assign(st, { rows: [], files: "", outCount: 0, slips: [], res: null });
      st.links.clear(); st.blocked.clear();
      drawStmt(); drawSlips(); run();
    };
    drawStmt(); drawSlips();
  }
  run();
}

function drawStmt() {
  const el = $("#rc-stmt");
  if (!el) return;
  if (!st.rows.length) { el.innerHTML = st.files ? `<p class="hint">ไม่พบรายการเงินเข้าใน ${escapeHtml(st.files)}</p>` : ""; return; }
  const dates = st.rows.filter((r) => r.date).map((r) => r.date);
  const unsure = st.rows.filter((r) => r.dir === "?").length;
  el.innerHTML = `
    <div class="alert alert-info" style="margin:0">📄 ${escapeHtml(st.files)}<br>
      เงินเข้า <strong>${st.rows.length}</strong> รายการ รวม <strong>${baht(st.rows.reduce((a, r) => a + r.amount, 0))}</strong> บาท
      ${dates.length ? `· ${fmtDT(dates[0], false)} – ${fmtDT(dates[dates.length - 1], false)}` : ""}
      ${st.outCount ? `<br><span class="hint">ข้ามรายการเงินออก ${st.outCount} รายการ</span>` : ""}
      ${unsure ? `<br>⚠️ ${unsure} รายการไม่แน่ใจว่าเป็นเงินเข้า (ติดป้าย "?" — กดตัดออกได้)` : ""}</div>
    <details style="margin-top:6px"><summary class="hint">ดูรายการที่อ่านได้ (ตรวจว่าอ่านถูก)</summary>
      <div class="ledger-wrap"><table class="ledger"><thead><tr><th>วันที่-เวลา</th><th class="r">ยอด</th><th>รายละเอียด</th><th class="c">ใช้</th></tr></thead>
      <tbody>${st.rows.map((r) => `<tr><td class="nowrap">${fmtDT(r.date, r.hasTime)}${r.dir === "?" ? ' <span class="chip pending">?</span>' : ""}</td>
        <td class="r">${baht(r.amount)}</td><td class="small muted">${escapeHtml(r.desc)}</td>
        <td class="c"><input type="checkbox" class="rc-use" data-k="${escapeHtml(r.key)}" ${r.exclude ? "" : "checked"}></td></tr>`).join("")}</tbody></table></div>
    </details>`;
  $$(".rc-use", el).forEach((cb) => (cb.onchange = () => { const r = st.rows.find((x) => x.key === cb.dataset.k); if (r) r.exclude = !cb.checked; run(); }));
}

function drawSlips() {
  const el = $("#rc-slip-list");
  if (!el) return;
  el.innerHTML = st.slips.map((s) => `
    <div class="order" style="display:flex;gap:10px;align-items:center;cursor:default;margin-bottom:6px;border-left-color:${s.dupOf || s.dupSlip ? "var(--muted)" : "var(--gold)"}">
      <img src="${s.url}" alt="" style="width:52px;height:72px;object-fit:cover;border-radius:6px;cursor:zoom-in" data-zoom="${s.id}">
      <div style="flex:1;min-width:0">
        <div class="meta" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(s.name)}</div>
        ${s.savedAs ? `<span class="chip verified">บันทึกแล้ว: ${escapeHtml(s.savedAs)}</span>` : s.dupOf ? `<span class="chip verified">มีในระบบแล้ว: ${escapeHtml(s.dupOf)}</span>` : s.dupSlip ? '<span class="chip rejected">สลิปซ้ำ</span>' : ""}
        ${s.status ? `<span class="chip pending">${escapeHtml(s.status)}</span>` : ""}
        <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap">
          <input type="number" step="0.01" min="0" inputmode="decimal" placeholder="ยอดเงิน" value="${s.amount ?? ""}" data-amt="${s.id}" style="width:110px">
          <input type="datetime-local" value="${toLocalInput(s.date)}" data-dt="${s.id}" style="width:190px">
          <button class="btn btn-sm btn-outline" data-rm="${s.id}" aria-label="ลบสลิป">✕</button>
        </div>
      </div>
    </div>`).join("");
  const find = (id) => st.slips.find((s) => s.id === id);
  $$("[data-amt]", el).forEach((i) => (i.onchange = () => { find(i.dataset.amt).amount = parseFloat(i.value) || null; run(); }));
  $$("[data-dt]", el).forEach((i) => (i.onchange = () => { find(i.dataset.dt).date = i.value ? new Date(i.value) : null; run(); }));
  $$("[data-rm]", el).forEach((b) => (b.onclick = () => { st.slips = st.slips.filter((s) => s.id !== b.dataset.rm); drawSlips(); run(); }));
  $$("[data-zoom]", el).forEach((im) => (im.onclick = () => {
    const lb = document.createElement("div"); lb.className = "lightbox"; lb.innerHTML = `<img src="${im.src}" alt="">`; lb.onclick = () => lb.remove(); document.body.append(lb);
  }));
}

function drawResults() {
  const el = $("#rc-res");
  if (!el) return;
  const r = st.res;
  if (!r) { el.innerHTML = `<p class="hint" style="text-align:center;margin:24px 0">อัปโหลด statement เพื่อเริ่มตรวจ</p>`; return; }
  const sum = (a, f = (x) => x.amount) => a.reduce((s, x) => s + f(x), 0);
  const stat = (l, n, v, cls = "") => `<div class="stat ${cls}"><div class="l">${l}</div><div class="v">${baht(v)}</div><div class="s">${n} รายการ</div></div>`;
  const pendingMatched = r.matched.filter((row) => { const it = r.match.get(row.key); return it.kind === "order" && it.o.status === "pending"; }).length;

  const pickOptions = (row) => r.unused
    .map((it) => ({ it, d: Math.abs(it.amount - row.amount), t: it.time && row.date ? Math.abs(it.time - row.date) : 9e15 }))
    .sort((a, b) => a.d - b.d || a.t - b.t).slice(0, 30)
    .map(({ it }) => `<option value="${it.id}">${escapeHtml(itemLabel(it))} · ${baht(it.amount)} บ. · ${fmtDT(it.time)}</option>`).join("");

  el.innerHTML = `
    <div class="stats">
      ${stat("🏦 เงินเข้าใน statement", r.rows.length, sum(r.rows), "gold")}
      ${stat("✅ จับคู่ได้", r.matched.length, sum(r.matched))}
      ${stat("🟠 เงินเข้า ไม่มีผู้แจ้ง", r.unreported.length, sum(r.unreported), "gold")}
      ${stat("🔴 แจ้งแล้ว ไม่พบเงินเข้า", r.missing.length, sum(r.missing))}
    </div>

    <div class="card">
      <h2>🟠 เงินเข้า แต่ไม่มีผู้แจ้ง (${r.unreported.length})</h2>
      ${r.unreported.length ? `
      <p class="hint" style="margin-top:0">บันทึกเป็นผู้ร่วมทำบุญ (ใส่ชื่อได้ถ้าทราบ) หรือเลือกจับคู่กับรายการที่แจ้งยอดไม่ตรง</p>
      <div class="ledger-wrap"><table class="ledger"><thead><tr><th>วันที่-เวลา</th><th class="r">ยอด</th><th>รายละเอียด</th><th>จัดการ</th></tr></thead><tbody>
      ${r.unreported.map((row) => `<tr>
        <td class="nowrap">${fmtDT(row.date, row.hasTime)}${row.dir === "?" ? ' <span class="chip pending" title="ไม่แน่ใจว่าเป็นเงินเข้า">?</span>' : ""}</td>
        <td class="r"><strong>${baht(row.amount)}</strong></td>
        <td class="small muted">${escapeHtml(row.desc)}</td>
        <td><div style="display:flex;gap:4px;flex-wrap:wrap">
          <button class="btn btn-sm btn-primary" data-save="${escapeHtml(row.key)}">➕ บันทึก</button>
          ${r.unused.length ? `<select data-link="${escapeHtml(row.key)}" style="width:auto;max-width:220px"><option value="">จับคู่เอง…</option>${pickOptions(row)}</select>` : ""}
          ${row.dir === "?" ? `<button class="btn btn-sm btn-outline" data-excl="${escapeHtml(row.key)}">ไม่ใช่เงินเข้า</button>` : ""}
        </div></td></tr>`).join("")}
      </tbody></table></div>
      <div class="actions"><button class="btn btn-sm btn-gold" id="rc-save-all">➕ บันทึกทั้งหมดเป็น "ผู้ไม่ประสงค์ออกนาม" (${r.unreported.length} รายการ · ${baht(sum(r.unreported))} บาท)</button></div>`
      : `<p class="hint">ไม่มี — เงินเข้าทุกรายการมีผู้แจ้งแล้ว 🎉</p>`}
    </div>

    <div class="card">
      <h2>🔴 แจ้งแล้ว แต่ไม่พบเงินเข้าใน statement (${r.missing.length})</h2>
      <p class="hint" style="margin-top:0">นับเฉพาะรายการโอนที่แจ้งในช่วงวันที่ของ statement — อาจเป็นสลิปปลอม ยอดที่แจ้งไม่ตรง หรือโอนเข้าคนละบัญชี</p>
      ${r.missing.length ? `<div class="ledger-wrap"><table class="ledger"><thead><tr><th>แจ้งเมื่อ</th><th>รายการ</th><th class="r">ยอดที่แจ้ง</th><th>สถานะ</th></tr></thead><tbody>
      ${r.missing.map((it) => `<tr ${it.o ? `data-open="${it.o.id}" style="cursor:pointer"` : ""}>
        <td class="nowrap">${fmtDT(it.time)}</td><td>${escapeHtml(itemLabel(it))}</td><td class="r">${baht(it.amount)}</td>
        <td>${it.o ? `<span class="chip ${it.o.status}">${STATUS_LABEL[it.o.status]}</span>` : '<span class="chip">สลิป</span>'}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="hint">ไม่มี</p>`}
    </div>

    <div class="card">
      <h2>✅ จับคู่ได้ (${r.matched.length})</h2>
      ${pendingMatched ? `<div class="actions" style="margin-top:0"><button class="btn btn-sm btn-primary" id="rc-confirm">✓ ยืนยัน "ชำระแล้ว" ทุกรายการที่รอตรวจ (${pendingMatched})</button></div>` : ""}
      ${r.matched.length ? `<div class="ledger-wrap"><table class="ledger"><thead><tr><th>เงินเข้า</th><th class="r">ยอด</th><th>รายการ</th><th>สถานะ</th><th></th></tr></thead><tbody>
      ${r.matched.map((row) => { const it = r.match.get(row.key); return `<tr>
        <td class="nowrap">${fmtDT(row.date, row.hasTime)}</td><td class="r">${baht(row.amount)}</td>
        <td ${it.o ? `data-open="${it.o.id}" style="cursor:pointer"` : ""}>${escapeHtml(itemLabel(it))}<div class="small muted">แจ้งเมื่อ ${fmtDT(it.time)}</div></td>
        <td>${it.o ? `<span class="chip ${it.o.status}">${STATUS_LABEL[it.o.status]}</span>` : `<button class="btn btn-sm btn-primary" data-saveslip="${escapeHtml(row.key)}">➕ บันทึกเข้าระบบ</button>`}</td>
        <td class="c">${it.o?.stmtKey === row.key ? "" : `<button class="btn btn-sm btn-outline" data-unlink="${escapeHtml(row.key)}" title="ไม่ใช่คู่นี้">✕</button>`}</td></tr>`; }).join("")}
      </tbody></table></div>` : `<p class="hint">ยังไม่มี</p>`}
    </div>`;

  const rowOf = (k) => r.rows.find((x) => x.key === k);
  $$("[data-save]", el).forEach((b) => (b.onclick = () => openSaveForm(rowOf(b.dataset.save))));
  $$("[data-saveslip]", el).forEach((b) => (b.onclick = () => openSaveForm(rowOf(b.dataset.saveslip), r.match.get(b.dataset.saveslip)?.s)));
  $$("[data-link]", el).forEach((s) => (s.onchange = () => { if (s.value) { st.links.set(s.dataset.link, s.value); run(); } }));
  $$("[data-excl]", el).forEach((b) => (b.onclick = () => { const row = st.rows.find((x) => x.key === b.dataset.excl); if (row) row.exclude = true; drawStmt(); run(); }));
  $$("[data-unlink]", el).forEach((b) => (b.onclick = () => {
    const k = b.dataset.unlink, it = r.match.get(k);
    st.links.delete(k);
    if (it) st.blocked.add(`${k}|${it.id}`);
    run();
  }));
  $$("[data-open]", el).forEach((t) => (t.onclick = () => ctx.openOrder(t.dataset.open)));
  $("#rc-save-all") && ($("#rc-save-all").onclick = saveAllUnreported);
  $("#rc-confirm") && ($("#rc-confirm").onclick = confirmMatched);
}
