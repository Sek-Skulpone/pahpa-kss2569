// ร้านค้าในงาน (จองล็อก + เต็นท์) — เก็บใน collection "shops" (อ่าน/เขียนได้เฉพาะแอดมิน)
import { db, collection, onSnapshot, doc, setDoc, deleteDoc, serverTimestamp } from "./firebase.js?v=25";
import { $, baht, escapeHtml, toast } from "./common.js?v=25";

const LOTS = 10;          // จำนวนล็อกที่เปิดรับ
const FEE_PER_LOT = 300;  // ค่าที่ต่อล็อก (บาท)

let ctx = null;
let shops = [];
let unsub = null;
let q = "";

const lotsText = (s) => {
  const a = [...(s.lots || [])].sort((x, y) => x - y);
  if (!a.length) return "—";
  return a.length > 1 && a[a.length - 1] - a[0] === a.length - 1 ? `${a[0]}–${a[a.length - 1]}` : a.join(", ");
};
const firstLot = (s) => Math.min(...(s.lots?.length ? s.lots : [99]));
const telLink = (p) => (p ? `<a href="tel:${escapeHtml(p.replace(/[^\d+]/g, ""))}">${escapeHtml(p)}</a>` : "");

export function renderShops(box, context) {
  ctx = context;
  if (!box.dataset.ready) {
    box.dataset.ready = "1";
    box.innerHTML = `
      <div class="toolbar">
        <input id="sh-q" type="search" placeholder="ค้นหา ชื่อร้าน / ผู้ติดต่อ / เบอร์ / สินค้า">
        <button class="btn btn-sm btn-primary" id="sh-add">➕ เพิ่มร้านค้า</button>
        <button class="btn btn-sm btn-outline" id="sh-copy">📋 คัดลอกรายชื่อ</button>
        <button class="btn btn-sm btn-outline" id="sh-csv">⬇️ Excel (CSV)</button>
      </div>
      <div class="stats" id="sh-stats"></div>
      <div class="card" style="padding:0;overflow:hidden">
        <div class="ledger-wrap"><table class="ledger" id="sh-table"></table></div>
      </div>
      <p class="hint">แตะแถวเพื่อแก้ไข · ล็อกละ ${baht(FEE_PER_LOT)} บาท มีเต็นท์ให้ · รับอาหารและของปิ้งย่าง (งดน้ำดื่ม แอลกอฮอล์ ขนมขบเคี้ยว)</p>`;
    $("#sh-q").oninput = (e) => { q = e.target.value; draw(); };
    $("#sh-add").onclick = () => openForm();
    $("#sh-copy").onclick = copyList;
    $("#sh-csv").onclick = exportCsv;
    $("#sh-table").onclick = (e) => {
      if (e.target.closest("a")) return;
      const row = e.target.closest("[data-id]");
      const free = e.target.closest("[data-free]");
      if (row) openForm(shops.find((s) => s.id === row.dataset.id));
      else if (free) openForm(null, Number(free.dataset.free));
    };
  }
  watchShops();
  draw();
}

// ติดตามข้อมูลร้านค้า (เรียกตอนเปิดหลังบ้าน เพื่อให้หน้าภาพรวมนับยอดร้านค้าได้ด้วย)
let onChange = null;
export function watchShops(cb) {
  if (cb) onChange = cb;
  if (unsub) return;
  unsub = onSnapshot(collection(db, "shops"), (snap) => {
    shops = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => firstLot(a) - firstLot(b));
    draw();
    onChange?.();
  }, (e) => toast("โหลดร้านค้าไม่สำเร็จ: " + e.message, "err"));
}

/** สรุปเงินค่าที่ร้านค้า: รับแล้ว / ค้างรับ / ถ้าเต็มทุกล็อกจะได้เพิ่มอีกเท่าไร */
export function shopMoney() {
  const used = new Set(shops.flatMap((s) => s.lots || [])).size;
  const fee = shops.reduce((a, s) => a + (Number(s.fee) || 0), 0);
  const paid = shops.filter((s) => s.paid).reduce((a, s) => a + (Number(s.fee) || 0), 0);
  return { count: shops.length, used, lots: LOTS, paid, pending: fee - paid, unpaid: shops.filter((s) => !s.paid).length, freeLotsValue: Math.max(LOTS - used, 0) * FEE_PER_LOT };
}

function draw() {
  if (!$("#sh-table")) return;
  const used = new Set(shops.flatMap((s) => s.lots || []));
  const fee = shops.reduce((a, s) => a + (Number(s.fee) || 0), 0);
  const paid = shops.filter((s) => s.paid).reduce((a, s) => a + (Number(s.fee) || 0), 0);
  const unpaid = shops.filter((s) => !s.paid).length;
  $("#sh-stats").innerHTML = `
    <div class="stat"><div class="l">ล็อกที่จองแล้ว</div><div class="v">${used.size} / ${LOTS}</div><div class="s">ว่าง ${Math.max(LOTS - used.size, 0)} ล็อก</div></div>
    <div class="stat"><div class="l">จำนวนร้าน</div><div class="v">${shops.length}</div><div class="s">ร้าน</div></div>
    <div class="stat"><div class="l">รับเงินแล้ว</div><div class="v">${baht(paid)}</div><div class="s">บาท</div></div>
    <div class="stat"><div class="l">ค้างรับ</div><div class="v">${baht(fee - paid)}</div><div class="s">${unpaid ? `ค้างจ่าย ${unpaid} ร้าน` : "ครบทุกร้าน"}</div></div>
    <div class="stat gold"><div class="l">ถ้าจ่ายครบทุกร้าน</div><div class="v">${baht(fee)}</div><div class="s">บาท (ร้านที่จองแล้ว)</div></div>
    <div class="stat gold"><div class="l">ถ้าเต็ม ${LOTS} ล็อก</div><div class="v">${baht(fee + Math.max(LOTS - used.size, 0) * FEE_PER_LOT)}</div><div class="s">บาท</div></div>`;

  const s = q.trim().toLowerCase();
  const list = shops.filter((x) => !s || [x.shopName, x.contact, x.village, x.phone, x.goods, x.note].join(" ").toLowerCase().includes(s));
  const rows = [];
  if (!s) {
    // แสดงตามลำดับล็อก รวมล็อกว่าง
    const done = new Set();
    for (let lot = 1; lot <= LOTS; lot++) {
      const shop = shops.find((x) => (x.lots || []).includes(lot));
      if (shop) { if (!done.has(shop.id)) { done.add(shop.id); rows.push(rowHtml(shop)); } }
      else rows.push(`<tr data-free="${lot}" style="cursor:pointer"><td class="c">${lot}</td><td colspan="5" class="muted">ว่าง — แตะเพื่อเพิ่มร้าน</td></tr>`);
    }
    shops.filter((x) => !done.has(x.id)).forEach((x) => rows.push(rowHtml(x))); // ร้านที่ล็อกเกิน/ยังไม่ระบุล็อก
  } else list.forEach((x) => rows.push(rowHtml(x)));

  $("#sh-table").innerHTML = `
    <thead><tr><th class="c">ล็อก</th><th>ร้าน / ผู้ติดต่อ</th><th>ขาย</th><th>โทร</th><th class="r">ค่าที่</th><th class="c">ชำระ</th></tr></thead>
    <tbody>${rows.join("") || `<tr><td colspan="6" class="c muted" style="padding:24px">ไม่พบร้านค้า</td></tr>`}</tbody>`;
}

function rowHtml(x) {
  const who = [x.contact, x.village && "บ้าน" + x.village.replace(/^บ้าน\s*/, "")].filter(Boolean).join(" · ");
  return `<tr data-id="${x.id}" style="cursor:pointer">
    <td class="c nowrap"><strong>${lotsText(x)}</strong></td>
    <td><div class="nm">${escapeHtml(x.shopName || x.contact || "—")}</div>${who && x.shopName ? `<div class="sub">${escapeHtml(who)}</div>` : ""}
      ${x.note ? `<div class="sub small">📝 ${escapeHtml(x.note)}</div>` : ""}</td>
    <td>${escapeHtml(x.goods || "")}</td>
    <td class="nowrap">${telLink(x.phone)}</td>
    <td class="r">${baht(x.fee)}</td>
    <td class="c">${x.paid ? `<span class="chip verified">จ่ายแล้ว</span>` : `<span class="chip pending">ค้าง</span>`}</td></tr>`;
}

function parseLots(v) {
  const out = new Set();
  String(v).split(/[,\s]+/).filter(Boolean).forEach((p) => {
    const m = p.match(/^(\d+)(?:[-–](\d+))?$/);
    if (!m) throw new Error(`เลขล็อก "${p}" ไม่ถูกต้อง`);
    const a = +m[1], b = +(m[2] || m[1]);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
  });
  return [...out].sort((a, b) => a - b);
}

function openForm(shop = null, lot = null) {
  const x = shop || { lots: lot ? [lot] : [], fee: FEE_PER_LOT };
  ctx.openModal(`
    <h2>🏪 ${shop ? "แก้ไขร้านค้า" : "เพิ่มร้านค้า"}</h2>
    <div class="row">
      <div><label for="sh-lots">ล็อกที่</label><input id="sh-lots" type="text" placeholder="เช่น 3 หรือ 1-2" value="${escapeHtml(x.lots?.length ? lotsText(x).replace("–", "-") : "")}"></div>
      <div><label for="sh-fee">ค่าที่ (บาท)</label><input id="sh-fee" type="number" inputmode="numeric" min="0" value="${Number(x.fee) || 0}"></div>
    </div>
    <label for="sh-name">ชื่อร้าน</label><input id="sh-name" type="text" value="${escapeHtml(x.shopName || "")}" placeholder="เช่น ลูกชิ้นยายอ้วน">
    <div class="row">
      <div><label for="sh-contact">ผู้ติดต่อ</label><input id="sh-contact" type="text" value="${escapeHtml(x.contact || "")}"></div>
      <div><label for="sh-village">บ้าน / ที่อยู่</label><input id="sh-village" type="text" value="${escapeHtml(x.village || "")}" placeholder="เช่น บ้านโคกสี"></div>
    </div>
    <div class="row">
      <div><label for="sh-goods">สินค้าที่ขาย</label><input id="sh-goods" type="text" value="${escapeHtml(x.goods || "")}"></div>
      <div><label for="sh-phone">เบอร์โทร</label><input id="sh-phone" type="tel" value="${escapeHtml(x.phone || "")}"></div>
    </div>
    <label for="sh-note">หมายเหตุ</label><input id="sh-note" type="text" value="${escapeHtml(x.note || "")}">
    <label class="switch"><input type="checkbox" id="sh-paid" ${x.paid ? "checked" : ""}> จ่ายค่าที่แล้ว</label>
    <div class="actions">
      <button class="btn btn-primary" id="sh-save" style="flex:1">💾 บันทึก</button>
      ${shop ? `<button class="btn btn-outline" id="sh-del" style="color:var(--danger)">🗑️ ลบ</button>` : ""}
    </div>`);
  const syncFee = () => {
    if (shop) return;
    try { const n = parseLots($("#sh-lots").value).length; if (n) $("#sh-fee").value = n * FEE_PER_LOT; } catch {}
  };
  $("#sh-lots").oninput = syncFee;
  $("#sh-save").onclick = () => save(shop);
  if (shop) $("#sh-del").onclick = () => remove(shop);
}

async function save(shop) {
  let lots;
  try { lots = parseLots($("#sh-lots").value); } catch (e) { return toast(e.message, "err"); }
  const bad = lots.find((n) => n < 1 || n > LOTS);
  if (bad) return toast(`ล็อกต้องอยู่ระหว่าง 1–${LOTS}`, "err");
  const clash = shops.find((s) => s.id !== shop?.id && (s.lots || []).some((n) => lots.includes(n)));
  if (clash) return toast(`ล็อกนี้เป็นของ "${clash.shopName || clash.contact}" แล้ว`, "err");
  const data = {
    lots,
    shopName: $("#sh-name").value.trim(),
    contact: $("#sh-contact").value.trim(),
    village: $("#sh-village").value.trim(),
    goods: $("#sh-goods").value.trim(),
    phone: $("#sh-phone").value.trim(),
    note: $("#sh-note").value.trim(),
    fee: Number($("#sh-fee").value) || 0,
    paid: $("#sh-paid").checked,
    updatedAt: serverTimestamp(),
    updatedBy: ctx.statusBy(),
  };
  if (!data.shopName && !data.contact) return toast("กรุณาระบุชื่อร้านหรือผู้ติดต่อ", "err");
  const id = shop?.id || "SH" + Date.now().toString(36).toUpperCase();
  if (!shop) data.createdAt = serverTimestamp();
  $("#sh-save").disabled = true;
  try {
    await setDoc(doc(db, "shops", id), data, { merge: true });
    toast("บันทึกร้านค้าแล้ว", "ok");
    ctx.closeModal();
  } catch (e) {
    toast("บันทึกไม่สำเร็จ: " + e.message, "err");
    $("#sh-save").disabled = false;
  }
}

async function remove(shop) {
  const btn = $("#sh-del");
  if (btn.dataset.sure !== "1") {
    btn.dataset.sure = "1";
    btn.textContent = "แตะอีกครั้งเพื่อยืนยันลบ";
    return;
  }
  try {
    await deleteDoc(doc(db, "shops", shop.id));
    toast("ลบร้านค้าแล้ว", "ok");
    ctx.closeModal();
  } catch (e) {
    toast("ลบไม่สำเร็จ: " + e.message, "err");
  }
}

function copyList() {
  const lines = shops.map((x) => `ร้านที่ ${lotsText(x).replace("–", " - ")} ${[x.shopName, x.contact, x.village, x.goods && "ขาย" + x.goods.replace(/^ขาย\s*/, "")].filter(Boolean).join(" ")}${x.phone ? ` (${x.phone})` : ""}${x.paid ? " ✅" : ""}`);
  const used = new Set(shops.flatMap((s) => s.lots || [])).size;
  const text = `🏪 ร้านค้างานผ้าป่า (${used}/${LOTS} ล็อก)\n` + lines.join("\n") + (used < LOTS ? `\nเหลือว่าง ${LOTS - used} ล็อก` : "\nเต็มแล้ว");
  navigator.clipboard.writeText(text).then(() => toast("คัดลอกรายชื่อแล้ว", "ok"), () => toast("คัดลอกไม่สำเร็จ", "err"));
}

function exportCsv() {
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const out = [["ล็อก", "ชื่อร้าน", "ผู้ติดต่อ", "บ้าน/ที่อยู่", "สินค้า", "เบอร์โทร", "ค่าที่", "ชำระแล้ว", "หมายเหตุ"].map(esc).join(",")];
  shops.forEach((x) => out.push([lotsText(x), x.shopName, x.contact, x.village, x.goods, x.phone, x.fee, x.paid ? "ใช่" : "ยัง", x.note].map(esc).join(",")));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(["﻿" + out.join("\r\n")], { type: "text/csv;charset=utf-8" }));
  a.download = `ร้านค้า-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}
