// แผนภูมิวงกลม: เงินที่ตรวจแล้วมาจากไหนบ้าง (หน้าภาพรวม)
import { baht, escapeHtml } from "./common.js?v=25";
import { schoolOf } from "./schools.js?v=3";

// สีตามประเภท (คงที่ ไม่เปลี่ยนตามลำดับยอด) — ผ่าน validate_palette.js (light) แล้ว
const SOURCES = [
  { key: "donation", label: "🙏 ร่วมทำบุญ (บุคคล/ทั่วไป)", color: "#257de0" },
  { key: "school", label: "🏫 ร่วมทำบุญในนามโรงเรียน", color: "#f47230" },
  { key: "shirt", label: "👕 ขายเสื้อ", color: "#00b894" },
  { key: "ticket", label: "🎟️ บัตรรำวง", color: "#f2a600" },
];

const isPaid = (o) => o.status === "verified" || o.status === "delivered";
const amountOf = (o) => Number(o.type === "donation" ? o.amount ?? o.total : o.total) || 0;
const sourceOf = (o) => (o.type === "donation" ? (schoolOf(o) ? "school" : "donation") : o.type);

export function sourcesChartHtml(orders) {
  const rows = SOURCES.map((s) => ({ ...s, sum: 0, n: 0 }));
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));
  orders.filter(isPaid).forEach((o) => {
    const r = byKey[sourceOf(o)];
    if (!r) return;
    r.sum += amountOf(o);
    r.n += 1;
  });
  const total = rows.reduce((a, r) => a + r.sum, 0);
  if (!total) return "";

  // donut — ช่องว่าง 2px สีพื้นระหว่างชิ้น
  const R = 90, r0 = 56, C = 100;
  const pt = (rad, a) => [C + rad * Math.sin(a), C - rad * Math.cos(a)];
  let a0 = 0;
  const slices = rows.filter((r) => r.sum > 0).map((r) => {
    const frac = r.sum / total;
    const a1 = a0 + frac * 2 * Math.PI;
    const big = a1 - a0 > Math.PI ? 1 : 0;
    let d;
    if (frac > 0.9999) {
      d = `M${C},${C - R}A${R},${R} 0 1 1 ${C - 0.01},${C - R}ZM${C},${C - r0}A${r0},${r0} 0 1 0 ${C + 0.01},${C - r0}Z`;
    } else {
      const [x1, y1] = pt(R, a0), [x2, y2] = pt(R, a1), [x3, y3] = pt(r0, a1), [x4, y4] = pt(r0, a0);
      d = `M${x1},${y1}A${R},${R} 0 ${big} 1 ${x2},${y2}L${x3},${y3}A${r0},${r0} 0 ${big} 0 ${x4},${y4}Z`;
    }
    a0 = a1;
    const pct = (frac * 100).toLocaleString("th-TH", { maximumFractionDigits: 1 });
    return `<path d="${d}" fill="${r.color}" stroke="#fff" stroke-width="2" stroke-linejoin="round" data-tip="${escapeHtml(`${r.label}\n${baht(r.sum)} บาท · ${pct}% · ${r.n} รายการ`)}"><title>${escapeHtml(`${r.label}: ${baht(r.sum)} บาท (${pct}%)`)}</title></path>`;
  }).join("");

  const legend = rows.map((r) => {
    const pct = total ? (r.sum / total) * 100 : 0;
    return `<tr${r.sum ? "" : ' class="muted"'}>
      <td><span class="sw" style="background:${r.color}"></span>${escapeHtml(r.label)}</td>
      <td class="r">${r.n}</td>
      <td class="r"><strong>${baht(r.sum)}</strong></td>
      <td class="r">${pct.toLocaleString("th-TH", { maximumFractionDigits: 1 })}%</td></tr>`;
  }).join("");

  return `
    <div class="card src-chart">
      <h2>เงินมาจากไหนบ้าง <span class="hint" style="font-size:.85rem">(เฉพาะที่ตรวจแล้ว)</span></h2>
      <div class="src-wrap">
        <div class="src-donut">
          <svg viewBox="0 0 200 200" role="img" aria-label="แผนภูมิวงกลมแหล่งที่มาของเงิน รวม ${baht(total)} บาท">${slices}
            <text x="100" y="94" text-anchor="middle" class="c-l">รวมทั้งหมด</text>
            <text x="100" y="116" text-anchor="middle" class="c-v">${baht(Math.round(total))}</text>
          </svg>
          <div class="src-tip" hidden></div>
        </div>
        <table class="tbl src-legend">
          <thead><tr><th>แหล่งที่มา</th><th class="r">รายการ</th><th class="r">บาท</th><th class="r">%</th></tr></thead>
          <tbody>${legend}</tbody>
          <tfoot><tr><td>รวม</td><td class="r">${rows.reduce((a, r) => a + r.n, 0)}</td><td class="r"><strong>${baht(total)}</strong></td><td class="r">100%</td></tr></tfoot>
        </table>
      </div>
    </div>`;
}

/** tooltip ตอนชี้/แตะชิ้นวงกลม */
export function bindSourcesChart(root) {
  const box = root.querySelector(".src-donut");
  if (!box) return;
  const tip = box.querySelector(".src-tip");
  const show = (e) => {
    const p = e.target.closest("path[data-tip]");
    box.querySelectorAll("path").forEach((x) => x.classList.toggle("dim", !!p && x !== p));
    if (!p) return (tip.hidden = true);
    const b = box.getBoundingClientRect();
    tip.textContent = p.dataset.tip;
    tip.hidden = false;
    tip.style.left = `${Math.min(e.clientX - b.left + 12, b.width - 150)}px`;
    tip.style.top = `${e.clientY - b.top + 12}px`;
  };
  box.addEventListener("pointermove", show);
  box.addEventListener("pointerdown", show);
  box.addEventListener("pointerleave", () => { tip.hidden = true; box.querySelectorAll("path").forEach((x) => x.classList.remove("dim")); });
}
