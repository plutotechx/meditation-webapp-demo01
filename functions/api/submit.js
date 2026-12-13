// functions/api/submit.js — v3.2 (+ tzName passthrough, + verify-after-malformed)
// =====================================================================
// CHANGELOG v1 → v3.0:
//   [FIX] เพิ่ม retry 1 ครั้ง เมื่อ GAS timeout (cold start protection)
//   [FIX] เพิ่ม timeout เป็น 28s (จาก 25s) — GAS อาจใช้เวลา 20s+ ตอน cold start
//   [FIX] retry delay 2s ก่อน retry ครั้งที่ 2
//   [FIX] error message ที่ชัดเจนขึ้น สำหรับแต่ละ case
//   [FIX] เพิ่ม X-Attempts header เพื่อ debug
// CHANGELOG v3.0 → v3.1:
//   [FIX] เปลี่ยน success condition เป็น out.ok === true (ป้องกัน GAS คืน HTML พร้อม 200)
//   [FIX] เพิ่ม || {} หลัง JSON.parse ป้องกัน TypeError เมื่อ GAS คืน null
// =====================================================================

import { json } from "./_util.js";

const FETCH_TIMEOUT  = 28000; // 28s — เผื่อ GAS cold start
const RETRY_DELAY_MS = 2000;  // รอ 2 วินาที ก่อน retry
const MAX_RETRIES    = 1;     // retry สูงสุด 1 ครั้ง (รวม = 2 attempts)

async function fetchWithTimeout(url, options, timeoutMs) {
  const ctrl  = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// v3.2: GAS ตอบผิดรูป (เช่น "null" ช่วง cold start) แต่ข้อมูลอาจถูกบันทึกแล้ว
// → ถาม GAS ซ้ำว่ามีรายการนี้ในชีตหรือยัง ถ้ามีให้ถือว่าสำเร็จ
async function verifySaved(gasUrl, secret, name, logDate, session) {
  try {
    const m = String(session).match(/ครั้งที่\s*([123])/);
    if (!m) return null;
    const u = new URL(gasUrl);
    u.searchParams.set("action",  "checkStatus");
    u.searchParams.set("secret",  secret);
    u.searchParams.set("name",    name);
    u.searchParams.set("logDate", logDate);
    const res = await fetchWithTimeout(u.toString(), { method: "GET" }, 15000);
    const d = JSON.parse(await res.text());
    if (!d || d.ok !== true || !d.sessions) return null;
    const s = d.sessions["s" + m[1]];
    if (s && s.mark === "✅") return { doneCount: d.doneCount, sessions: d.sessions };
    return null;
  } catch (_) {
    return null;
  }
}

export async function onRequestPost(ctx) {
  const { request, env } = ctx;
  try {
    const body = await request.json().catch(() => ({}));
    const { name, logDate, session, duration, weekday, clientNow, tzOffsetMin, tzName } = body || {};

    if (!name || !logDate || !session || !duration) {
      return json({ ok: false, error: "missing_fields" }, 400);
    }

    const GAS_URL = env?.GAS_URL || ctx.cloudflare?.env?.GAS_URL;
    const SECRET  = env?.SECRET  || ctx.cloudflare?.env?.SECRET;
    if (!GAS_URL || !SECRET) {
      return json({ ok: false, error: "missing_env" }, 500);
    }

    // ── Validate timezone ──
    const DRIFT_MINUTES = 10;
    const MS_PER_MIN    = 60 * 1000;

    const off = Number(tzOffsetMin);
    if (!Number.isFinite(off) || Math.abs(off) > 14 * 60) {
      return json({ ok: false, error: "bad_tzOffsetMin" }, 400);
    }

    const m = String(logDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) {
      return json({ ok: false, error: "bad_logDate_format" }, 400);
    }

    const clientMs = Date.parse(String(clientNow || ""));
    if (!Number.isFinite(clientMs)) {
      return json({ ok: false, error: "bad_clientNow" }, 400);
    }

    const serverMs  = Date.now();
    const driftMs   = Math.abs(serverMs - clientMs);
    if (driftMs > DRIFT_MINUTES * MS_PER_MIN) {
      return json({
        ok: false,
        error: "clock_drift_too_large",
        detail: { driftMinutes: Math.round(driftMs / MS_PER_MIN) }
      }, 400);
    }

    const toLocalISODate = (utcMs, tzOff) => {
      const localMs = utcMs - (tzOff * MS_PER_MIN);
      const d = new Date(localMs);
      const y  = d.getUTCFullYear();
      const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
      const da = String(d.getUTCDate()).padStart(2, "0");
      return `${y}-${mo}-${da}`;
    };

    const serverLocalDay = toLocalISODate(serverMs, off);
    if (String(logDate) !== serverLocalDay) {
      return json({
        ok: false,
        error: "logDate_mismatch_server_local_day",
        detail: { expected: serverLocalDay, got: String(logDate) }
      }, 400);
    }

    const clientLocalDay = toLocalISODate(clientMs, off);
    if (String(logDate) !== clientLocalDay) {
      return json({
        ok: false,
        error: "logDate_mismatch_client_local_day",
        detail: { expected: clientLocalDay, got: String(logDate) }
      }, 400);
    }

    // ── Payload to GAS ──
    const payload = {
      secret: SECRET,
      name, logDate,
      weekday: weekday || "",
      session, duration,
      clientNow: clientNow || "",
      tzOffsetMin: off,
      tzName: String(tzName || "").slice(0, 80)
    };

    // ── Fetch with retry ──
    let res, out;
    let lastError = null;
    let attempts = 0;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      attempts = attempt + 1;

      // รอก่อน retry (ไม่รอตอน attempt แรก)
      if (attempt > 0) {
        await sleep(RETRY_DELAY_MS);
      }

      try {
        res = await fetchWithTimeout(GAS_URL, {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify(payload),
        }, FETCH_TIMEOUT);

        // อ่าน raw text ก่อน แล้วค่อย parse — เพื่อ debug ถ้า GAS คืน non-JSON
        const rawText = await res.text().catch(() => "");
        try { out = JSON.parse(rawText) || {}; } catch (_) { out = {}; }

        // log raw ถ้า parse ไม่ได้ หรือ GAS คืน non-JSON (เก็บแค่ 300 ตัวอักษร)
        if (!out || out.ok === undefined) {
          console.log("[submit] GAS raw response:", rawText.slice(0, 300));
        }

        // ✅ สำเร็จ — ต้องได้ ok: true ชัดเจน ป้องกัน GAS คืน HTML error พร้อม HTTP 200
        if (res.ok && out.ok === true) break;

        // GAS ตอบกลับแต่มี error — ถ้าเป็น server_busy ให้ retry
        if (out.error === "server_busy_retry" && attempt < MAX_RETRIES) {
          lastError = "server_busy_retry";
          continue;
        }

        // GAS ตอบ error อื่น — ไม่ต้อง retry
        break;

      } catch (fetchErr) {
        const isTimeout = fetchErr?.name === "AbortError";
        lastError = isTimeout ? "gas_timeout" : String(fetchErr);

        // ถ้า timeout + ยังเหลือ retry → ลองอีกครั้ง
        if (isTimeout && attempt < MAX_RETRIES) {
          continue;
        }

        // หมด retry แล้ว
        return json({
          ok: false,
          error: lastError,
          attempts,
          hint: isTimeout
            ? "เซิร์ฟเวอร์ตอบช้า กรุณาลองกดบันทึกอีกครั้ง"
            : "เกิดข้อผิดพลาดในการเชื่อมต่อ"
        }, 504);
      }
    }

    // ── Return response ──
    const headers = {
      "Content-Type":                "application/json; charset=utf-8",
      "Cache-Control":               "no-store",
      "Access-Control-Allow-Origin": "*",
      "X-Attempts":                  String(attempts),
    };

    // v3.2: GAS ตอบผิดรูป → ตรวจซ้ำว่าบันทึกแล้วหรือยัง
    if (!out || out.ok === undefined) {
      const verified = await verifySaved(GAS_URL, SECRET, name, logDate, session);
      if (verified) {
        return new Response(JSON.stringify({ ok: true, verified: true, status: verified }), { status: 200, headers });
      }
      return json({
        ok: false,
        error: "gas_malformed_response",
        hint: "เซิร์ฟเวอร์ตอบกลับไม่สมบูรณ์ กรุณากดบันทึกอีกครั้ง",
        attempts,
      }, 500);
    }

    const status = (res?.ok && out.ok === true) ? 200 : 500;
    return new Response(JSON.stringify(out), { status, headers });

  } catch (e) {
    return json({ ok: false, error: String(e) }, 500);
  }
}
