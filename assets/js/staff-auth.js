// เข้าระบบแบบเจ้าหน้าที่ (ใช้ร่วมกับหน้าจอโชว์ยอด / หน้าลงยอดด่วน)
// ใช้ "ลิงก์ลับ" เดียวกับหน้าหลังบ้าน (#k=คีย์) — เครื่องที่เคยเปิดลิงก์เจ้าหน้าที่แล้วจะเข้าได้เลย
import { app, db, doc, getDoc, setDoc, serverTimestamp } from "./firebase.js?v=25";
import {
  initializeAuth, browserLocalPersistence, inMemoryPersistence, signInAnonymously, onAuthStateChanged,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const lsSet = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch {} };

export const auth = app ? initializeAuth(app, { persistence: [browserLocalPersistence, inMemoryPersistence] }) : null;

export function clearStaffKey() { lsSet("staffKey", null); }

/** คืน Promise<user> เมื่อเข้าระบบแล้ว; reject ถ้าเครื่องนี้ไม่มีสิทธิ์ */
export function staffSignIn() {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get("k");
  if (fromHash) {
    lsSet("staffKey", fromHash);
    history.replaceState(null, "", location.pathname); // ไม่ให้คีย์ค้างบนจอ
  }
  const key = fromHash || lsGet("staffKey");
  return new Promise((resolve, reject) => {
    if (!auth) return reject(new Error("ยังไม่ได้ตั้งค่า Firebase"));
    let done = false;
    onAuthStateChanged(auth, async (user) => {
      if (done) return;
      if (!user) {
        if (!key) { done = true; return reject(new Error("no-key")); }
        signInAnonymously(auth).catch((e) => { done = true; reject(e); });
        return;
      }
      done = true;
      if (user.isAnonymous) {
        if (key) await setDoc(doc(db, "staffDevices", user.uid), { key, createdAt: serverTimestamp() }).catch(() => {});
        // ตรวจว่าเครื่องนี้ลงทะเบียนสำเร็จจริง (คีย์ผิด/ถูกยกเลิก จะไม่มีเอกสารนี้)
        const ok = await getDoc(doc(db, "staffDevices", user.uid)).then((s) => s.exists()).catch(() => false);
        if (!ok) { lsSet("staffKey", null); return reject(new Error("no-key")); }
      }
      resolve(user);
    });
  });
}
