// ยอดร่วมทำบุญแยกตามโรงเรียน (หน่วยงานภายนอกที่ส่งหนังสือ + สลิปมา)
import { db, doc, writeBatch, serverTimestamp, Timestamp } from "./firebase.js?v=25";
import { $, $$, baht, escapeHtml, genCode, toast, STATUS_LABEL } from "./common.js?v=25";
import { bahtText } from "./ledger.js?v=25";

const opt = { q: "", scope: "paid" };
let ctx = null;
const open = new Set();

// ---------- จัดกลุ่ม ----------
const SCHOOL_RE = /^\s*(โรงเรียน|รร\.?)\s*/;
const amountOf = (o) => Number(o.amount ?? o.total) || 0;
const baseName = (s) => String(s || "").replace(SCHOOL_RE, "").replace(/\s+/g, "").trim();
const fullSchool = (s) => (s ? "โรงเรียน" + baseName(s) : "");
const isPaid = (o) => o.status === "verified" || o.status === "delivered";

/** ชื่อโรงเรียนของรายการนี้ (ว่าง = ไม่ใช่ยอดจากโรงเรียน) */
export function schoolOf(o) {
  if (o.type !== "donation" || o.status === "rejected") return "";
  if (o.donorType === "school") return fullSchool(o.schoolName || o.fullName);
  if (o.donorType) return ""; // เช่น "group" = ครู/บุคลากรรวมกันโอน — นับแยก ไม่ใช่ยอดในนามโรงเรียน
  // เช่น "โรงเรียนดงมะไฟวิทยา" หรือ "ครูและบุคลากร โรงเรียนโพนงามศึกษา"
  const m = String(o.fullName || "").match(/(?:^|\s)(โรงเรียน|รร\.)\s*(\S+)/);
  if (m) return fullSchool(m[2]);
  return ""; // บุคคลที่แค่ระบุหน่วยงานเป็นโรงเรียน ไม่นับ (นับเฉพาะยอดในนามโรงเรียน)
}

function groups() {
  const q = opt.q.trim().toLowerCase();
  const map = new Map();
  ctx.orders.forEach((o) => {
    const name = schoolOf(o);
    if (!name) return;
    if (opt.scope === "paid" && !isPaid(o)) return;
    const k = baseName(name);
    if (!map.has(k)) map.set(k, { key: k, name, area: "", items: [], total: 0 });
    const g = map.get(k);
    g.items.push(o);
    g.total += amountOf(o);
    if (!g.area) g.area = areaOf(o);
  });
  return [...map.values()]
    .filter((g) => !q || [g.name, g.area, ...g.items.map((o) => [o.letterNo, o.bankRef, o.payerName, o.code, o.fullName].join(" "))].join(" ").toLowerCase().includes(q))
    .map((g) => ({ ...g, items: g.items.sort((a, b) => ms(a) - ms(b)) }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, "th"));
}
const ms = (o) => o.transferAt?.toMillis?.() ?? o.createdAt?.toMillis?.() ?? 9e15;
const areaOf = (o) => [o.schoolDistrict && "อ." + o.schoolDistrict, o.schoolProvince && "จ." + o.schoolProvince].filter(Boolean).join(" ") || (o.donorType === "school" ? "" : o.workplace || "");
const fmtDate = (o) => {
  const ts = o.transferAt || o.createdAt;
  if (!ts?.toDate) return "—";
  const d = ts.toDate();
  const t = d.toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString("th-TH", { day: "numeric", month: "short", year: "2-digit" }) + (t === "00:00" ? "" : " " + t);
};

// ---------- UI ----------
export function renderSchools(box, context) {
  ctx = context;
  if (!box.dataset.ready) {
    box.dataset.ready = "1";
    box.innerHTML = `
      <div class="toolbar">
        <input id="sc-q" type="search" placeholder="ค้นหาโรงเรียน / อำเภอ / เลขหนังสือ / เลขอ้างอิง">
        <select id="sc-scope">
          <option value="paid">เฉพาะที่ตรวจแล้ว</option>
          <option value="all">ทั้งหมด (รวมรอตรวจ)</option>
        </select>
      </div>
      <div class="toolbar" style="margin-top:0">
        <button class="btn btn-sm btn-primary" id="sc-add">➕ บันทึกยอดจากโรงเรียน</button>
        <button class="btn btn-sm btn-outline" id="sc-print">🖨️ พิมพ์</button>
        <button class="btn btn-sm btn-outline" id="sc-csv">⬇️ Excel (CSV)</button>
      </div>
      <div class="card ledger-sum" id="sc-sum"></div>
      <div class="card" style="padding:0;overflow:hidden">
        <div class="ledger-wrap"><table class="ledger" id="sc-table"></table></div>
      </div>`;
    $("#sc-q").oninput = (e) => { opt.q = e.target.value; draw(); };
    $("#sc-scope").onchange = (e) => { opt.scope = e.target.value; draw(); };
    $("#sc-add").onclick = () => openAddForm();
    $("#sc-print").onclick = printReport;
    $("#sc-csv").onclick = exportCsv;
    $("#sc-table").onclick = (e) => {
      const row = e.target.closest("[data-g]");
      const item = e.target.closest("[data-o]");
      if (item) return ctx.openOrder(item.dataset.o);
      if (!row) return;
      open.has(row.dataset.g) ? open.delete(row.dataset.g) : open.add(row.dataset.g);
      draw();
    };
  }
  draw();
}

function draw() {
  const list = groups();
  const total = list.reduce((a, g) => a + g.total, 0);
  const n = list.reduce((a, g) => a + g.items.length, 0);
  $("#sc-sum").innerHTML = `
    <div class="ledger-total"><span>🏫 ${list.length.toLocaleString("th-TH")} โรงเรียน · ${n} รายการ</span><strong>${baht(total)} บาท</strong></div>
    <div class="muted">(${bahtText(total)})</div>
    <div class="muted small" style="margin-top:6px">แตะชื่อโรงเรียนเพื่อดูรายการโอนแต่ละครั้ง · แตะรายการเพื่อดูสลิป</div>`;
  const body = list.map((g, i) => {
    const isOpen = open.has(g.key);
    const pending = g.items.filter((o) => o.status === "pending").length;
    const head = `<tr data-g="${escapeHtml(g.key)}" style="cursor:pointer">
      <td class="c">${i + 1}</td>
      <td><div class="nm">${isOpen ? "▾" : "▸"} ${escapeHtml(g.name)}</div>${g.area ? `<div class="sub">${escapeHtml(g.area)}</div>` : ""}
        ${pending ? `<span class="chip pending">รอตรวจ ${pending}</span>` : ""}</td>
      <td class="c">${g.items.length}</td>
      <td class="r"><strong>${baht(g.total)}</strong></td></tr>`;
    if (!isOpen) return head;
    return head + g.items.map((o) => `<tr data-o="${o.id}" style="cursor:pointer;background:#fafaf5">
      <td></td>
      <td class="small">🗓️ ${fmtDate(o)} · ${escapeHtml(o.payMethod || "โอนเงิน")}
        ${o.letterNo ? `<div class="sub">📄 หนังสือ ${escapeHtml(o.letterNo)}${o.letterDate ? " ลว. " + escapeHtml(o.letterDate) : ""}</div>` : ""}
        ${o.bankRef ? `<div class="sub">🔖 อ้างอิง ${escapeHtml(o.bankRef)}</div>` : ""}
        ${o.payerName ? `<div class="sub">👤 ผู้โอน ${escapeHtml(o.payerName)}</div>` : o.donorType !== "school" ? `<div class="sub">👤 ${escapeHtml(o.fullName)}</div>` : ""}
        ${o.status !== "verified" ? `<span class="chip ${o.status}">${STATUS_LABEL[o.status] || o.status}</span>` : ""}</td>
      <td class="c muted small">${escapeHtml(o.code)}</td>
      <td class="r">${baht(amountOf(o))}</td></tr>`).join("");
  }).join("");
  $("#sc-table").innerHTML = `
    <thead><tr><th class="c">ที่</th><th>โรงเรียน</th><th class="c">ครั้ง</th><th class="r">ยอดรวม (บาท)</th></tr></thead>
    <tbody>${body || `<tr><td colspan="4" class="c muted" style="padding:24px">ยังไม่มียอดจากโรงเรียน</td></tr>`}</tbody>
    ${list.length ? `<tfoot><tr><td></td><td class="r"><strong>รวมทั้งสิ้น</strong></td><td class="c">${n}</td><td class="r"><strong>${baht(total)}</strong></td></tr></tfoot>` : ""}`;
}

// ---------- ส่งออก ----------
function exportCsv() {
  const list = groups();
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const line = (a) => a.map(esc).join(",");
  const out = [line(["สรุปยอดแยกตามโรงเรียน"]), line(["ที่", "โรงเรียน", "อำเภอ/จังหวัด", "จำนวนครั้ง", "ยอดรวม (บาท)"])];
  list.forEach((g, i) => out.push(line([i + 1, g.name, g.area, g.items.length, g.total])));
  const total = list.reduce((a, g) => a + g.total, 0);
  out.push(line(["", "รวม " + list.length + " โรงเรียน", "", list.reduce((a, g) => a + g.items.length, 0), total]), "");
  out.push(line(["รายละเอียดรายการ"]), line(["โรงเรียน", "วันที่โอน", "จำนวนเงิน", "ช่องทาง", "เลขที่หนังสือ", "ลงวันที่", "เลขอ้างอิงธนาคาร", "ผู้โอน", "รหัสในระบบ", "สถานะ", "หมายเหตุ"]));
  list.forEach((g) => g.items.forEach((o) => out.push(line([g.name, fmtDate(o), amountOf(o), o.payMethod || "โอนเงิน", o.letterNo, o.letterDate, o.bankRef, o.payerName || (o.donorType === "school" ? "" : o.fullName), o.code, STATUS_LABEL[o.status], o.note]))));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + out.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  a.download = `ยอดแยกตามโรงเรียน-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

function printReport() {
  const s = ctx.settings;
  const list = groups();
  const total = list.reduce((a, g) => a + g.total, 0);
  const trs = list.map((g, i) => `<tr><td class="c">${i + 1}</td><td>${escapeHtml(g.name)}</td><td>${escapeHtml(g.area)}</td>
    <td>${g.items.map((o) => `${fmtDate(o)} — ${baht(amountOf(o))}${o.letterNo ? ` (${escapeHtml(o.letterNo)})` : ""}`).join("<br>")}</td>
    <td class="r">${baht(g.total)}</td></tr>`).join("");
  const w = window.open("", "_blank");
  if (!w) return toast("เบราว์เซอร์บล็อกหน้าต่างพิมพ์ กรุณาอนุญาต pop-up", "err");
  w.document.write(`<!doctype html><html lang="th"><head><meta charset="utf-8"><title>สรุปยอดแยกตามโรงเรียน</title>
    <link href="https://fonts.googleapis.com/css2?family=Sarabun:wght@400;700&display=swap" rel="stylesheet">
    <style>body{font-family:Sarabun,sans-serif;font-size:14px;margin:24px;color:#000}h1{font-size:20px;text-align:center;margin:0}
      .sub{text-align:center;margin:4px 0 16px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #555;padding:5px 6px;vertical-align:top}
      th{background:#eee}.c{text-align:center}.r{text-align:right;white-space:nowrap}tfoot td{font-weight:700}@page{size:A4;margin:14mm}</style></head><body>
    <h1>สรุปยอดร่วมทำบุญจากโรงเรียน ${escapeHtml(s.eventTitle || "")}</h1>
    <div class="sub">${escapeHtml(s.eventSubtitle || "")}<br>${escapeHtml(s.eventDate || "")} · ${escapeHtml(s.schoolName || "")}</div>
    <table><thead><tr><th>ที่</th><th>โรงเรียน</th><th>อำเภอ / จังหวัด</th><th>วันที่โอน — ยอด (เลขที่หนังสือ)</th><th>รวม (บาท)</th></tr></thead>
    <tbody>${trs}</tbody>
    <tfoot><tr><td colspan="4" class="r">รวมทั้งสิ้น ${list.length} โรงเรียน (${bahtText(total)})</td><td class="r">${baht(total)}</td></tr></tfoot></table>
    <p style="margin-top:12px;font-size:12px">พิมพ์เมื่อ ${new Date().toLocaleString("th-TH")}</p>
    <script>document.fonts.ready.then(()=>setTimeout(()=>print(),300))<\/script></body></html>`);
  w.document.close();
}

// ---------- รูปสลิป/หนังสือ: รวมเป็นรูปเดียว (เก็บในช่อง slip) ----------
async function stitch(files) {
  const imgs = await Promise.all([...files].map((f) => createImageBitmap(f)));
  if (!imgs.length) return "";
  for (let dim = 1400; dim >= 500; dim = Math.round(dim * 0.8)) {
    const h = Math.min(dim, ...imgs.map((im) => im.height));
    const scaled = imgs.map((im) => Math.round(im.width * (h / im.height)));
    const c = document.createElement("canvas");
    c.width = Math.min(scaled.reduce((a, w) => a + w, 0), dim * 2);
    const k = c.width / scaled.reduce((a, w) => a + w, 0);
    c.height = Math.round(h * k);
    const g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, c.width, c.height);
    let x = 0;
    imgs.forEach((im, i) => { const w = Math.round(scaled[i] * k); g.drawImage(im, x, 0, w, c.height); x += w; });
    for (const q of [0.8, 0.68, 0.56]) {
      const url = c.toDataURL("image/jpeg", q);
      if (url.length < 390_000) return url;
    }
  }
  throw new Error("รูปมีขนาดใหญ่เกินไป");
}

// ---------- บันทึก ----------
function openAddForm() {
  const names = [...new Set(ctx.orders.map(schoolOf).filter(Boolean))].sort((a, b) => a.localeCompare(b, "th"));
  ctx.openModal(`
    <h2>🏫 บันทึกยอดจากโรงเรียน</h2>
    <p class="hint" style="margin-top:0">สำหรับหนังสือ + สลิปที่โรงเรียนอื่นส่งมา (บันทึกเป็น "ชำระแล้ว")</p>
    <label for="sf-name">ชื่อโรงเรียน</label>
    <input id="sf-name" type="text" list="sf-names" placeholder="เช่น โรงเรียนกุดเรือคำพิทยาคาร">
    <datalist id="sf-names">${names.map((n) => `<option value="${escapeHtml(n)}">`).join("")}</datalist>
    <div class="row">
      <div><label for="sf-district">อำเภอ</label><input id="sf-district" type="text"></div>
      <div><label for="sf-province">จังหวัด</label><input id="sf-province" type="text" value="สกลนคร"></div>
    </div>
    <div class="row">
      <div><label for="sf-letter">เลขที่หนังสือ <span class="opt">(ไม่บังคับ)</span></label><input id="sf-letter" type="text" placeholder="ศธ ..."></div>
      <div><label for="sf-letterdate">ลงวันที่</label><input id="sf-letterdate" type="text" placeholder="เช่น 9 ธ.ค. 2569"></div>
    </div>
    <div class="row">
      <div><label for="sf-amount">จำนวนเงิน (บาท)</label><input id="sf-amount" type="number" inputmode="decimal" min="1"></div>
      <div><label for="sf-method">ช่องทาง</label><select id="sf-method"><option>โอนเงิน</option><option>เงินสด</option><option>เช็ค</option><option>อื่นๆ</option></select></div>
    </div>
    <div class="row">
      <div><label for="sf-date">วันที่โอน</label><input id="sf-date" type="date"></div>
      <div><label for="sf-time">เวลา</label><input id="sf-time" type="time"></div>
    </div>
    <div class="row">
      <div><label for="sf-ref">เลขอ้างอิงธนาคาร</label><input id="sf-ref" type="text"></div>
      <div><label for="sf-payer">ชื่อผู้โอน (ตามสลิป)</label><input id="sf-payer" type="text"></div>
    </div>
    <label for="sf-note">หมายเหตุ</label><input id="sf-note" type="text">
    <label for="sf-files">รูปหนังสือ / สลิป <span class="opt">(เลือกได้หลายรูป จะรวมเป็นรูปเดียว)</span></label>
    <input id="sf-files" type="file" accept="image/*" multiple>
    <label class="switch"><input type="checkbox" id="sf-show" checked> แสดงในหน้ารายนามผู้ร่วมทำบุญ</label>
    <div id="sf-words" class="hint"></div>
    <div class="actions"><button class="btn btn-primary btn-block" id="sf-save">💾 บันทึก</button></div>`);
  $("#sf-amount").oninput = () => {
    const v = parseFloat($("#sf-amount").value);
    $("#sf-words").textContent = v > 0 ? `(${bahtText(v)})` : "";
  };
  $("#sf-save").onclick = save;
}

async function save() {
  const name = fullSchool($("#sf-name").value);
  const amount = Math.round((parseFloat($("#sf-amount").value) || 0) * 100) / 100;
  if (!baseName(name)) return toast("กรุณาระบุชื่อโรงเรียน", "err");
  if (!(amount > 0)) return toast("กรุณาระบุจำนวนเงิน", "err");
  const bankRef = $("#sf-ref").value.replace(/\s+/g, "").trim();
  if (bankRef) {
    const dup = ctx.orders.find((o) => o.bankRef === bankRef);
    if (dup) return toast(`เลขอ้างอิงนี้บันทึกแล้ว (${dup.code} · ${dup.fullName})`, "err");
  }
  const dateV = $("#sf-date").value, timeV = $("#sf-time").value;
  const when = dateV ? new Date(`${dateV}T${timeV || "00:00"}:00+07:00`) : null;
  const district = $("#sf-district").value.trim().replace(/^อ(ำเภอ|\.)\s*/, "");
  const province = $("#sf-province").value.trim().replace(/^จ(ังหวัด|\.)\s*/, "");
  const btn = $("#sf-save");
  btn.disabled = true;
  try {
    const files = $("#sf-files").files;
    const slip = files.length ? await stitch(files) : "";
    const code = genCode("DN");
    const o = {
      code, type: "donation", status: "verified", source: "manual", payMethod: $("#sf-method").value,
      donorType: "school", schoolName: name, schoolDistrict: district, schoolProvince: province,
      letterNo: $("#sf-letter").value.trim(), letterDate: $("#sf-letterdate").value.trim(),
      bankRef, payerName: $("#sf-payer").value.trim(),
      prefix: "อื่นๆ", firstName: name, lastName: "", fullName: name,
      position: "", workplace: [district && "อ." + district, province && "จ." + province].filter(Boolean).join(" "),
      phone: "", address: "", delivery: null, note: $("#sf-note").value.trim(),
      amount, subtotal: amount, shipping: 0, total: amount,
      showName: $("#sf-show").checked, allowPublish: false,
      hasSlip: !!slip, hasPhoto: false, slipRef: "", slipRaw: "", inBook: false,
      createdAt: when ? Timestamp.fromDate(when) : serverTimestamp(),
      transferAt: when ? Timestamp.fromDate(when) : null,
      statusAt: serverTimestamp(), statusBy: ctx.statusBy(),
    };
    const b = writeBatch(db);
    b.set(doc(db, "orders", code), o);
    if (slip) b.set(doc(db, "orderFiles", code), { slip, createdAt: serverTimestamp() });
    await b.commit();
    await ctx.syncPublicDonor({ ...o, id: code });
    toast(`บันทึกแล้ว ${name} ${baht(amount)} บาท`, "ok");
    ctx.closeModal();
  } catch (e) {
    toast("บันทึกไม่สำเร็จ: " + e.message, "err");
    btn.disabled = false;
  }
}
