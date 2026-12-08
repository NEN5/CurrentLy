// ESP32 ingestion + per-user dashboard data (MySQL). No in-memory store.
const router = require("express").Router();
const deviceRouter = require("express").Router();
const db = require("../data/db");
const requireAuth = require("../middleware/requireAuth");
const { deviceAuth } = require("./phones");
const { meralcoRate } = require("../services/defaultRate");
const meterCycle = require("../services/meterCycle");
const billCycle = require("../services/billCycle");

// A device counts as online / livePower is shown while its last reading is this fresh.
// Keep it above the firmware send interval (15-30 s) or the pill will flap.
const ONLINE_WINDOW_SEC = Number(process.env.ONLINE_WINDOW_SEC) || 60;
const PH_OFFSET_MS = 8 * 3600 * 1000; // Philippine time = UTC+8 (no DST)
// /summary reads raw readings for the last N PH days and daily_usage (rollup) for anything older.
// Keep it well below RETENTION_DAYS in services/retention.js.
const RAW_SUMMARY_DAYS = 3;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const SYMBOLS = { PHP: "₱" };

// ---------------------------------------------------------------------------
// ESP32 ingestion: POST /api/sensor-data   (also mounted as /api/telemetry)
// Header x-api-key = devices.api_key. Body: {voltage, current, power, energy}
// The only SQL the device can trigger: look up devices by api_key, INSERT one
// sensor_readings row, UPDATE that device's last_seen/status.
// ---------------------------------------------------------------------------
const LIMITS = { voltage: 500, current: 200, power: 50000, energy: 10000000 };
const MIN_GAP_MS = 2000; // max one accepted reading per device every 2 s
const FAIL_MAX = 30,
  FAIL_WINDOW_MS = 60000; // 30 bad keys / minute / IP
const lastAccepted = new Map(); // device id -> ms
const failures = new Map(); // ip -> { n, reset }

setInterval(() => {
  const now = Date.now();
  for (const [k, t] of lastAccepted)
    if (now - t > 60000) lastAccepted.delete(k);
  for (const [k, f] of failures) if (now > f.reset) failures.delete(k);
}, 60000).unref();

function blocked(ip) {
  const f = failures.get(ip);
  return !!f && Date.now() <= f.reset && f.n >= FAIL_MAX;
}
function noteFailure(ip) {
  const now = Date.now(),
    f = failures.get(ip);
  if (!f || now > f.reset)
    failures.set(ip, { n: 1, reset: now + FAIL_WINDOW_MS });
  else f.n++;
}

async function ingest(req, res) {
  try {
    if (blocked(req.ip)) {
      res.set("Retry-After", "60");
      return res.status(429).json({ error: "Too many requests" });
    }

    const b = req.body || {};
    const key = String(req.get("x-api-key") || b.api_key || "").trim();
    if (!key) {
      noteFailure(req.ip);
      return res.status(401).json({ error: "Missing API key" });
    }
    if (!/^[A-Za-z0-9]{16,64}$/.test(key)) {
      noteFailure(req.ip);
      return res.status(401).json({ error: "Invalid API key" });
    }

    const [rows] = await db.execute(
      "SELECT id FROM devices WHERE api_key = ?",
      [key],
    );
    if (!rows.length) {
      noteFailure(req.ip);
      return res.status(401).json({ error: "Invalid API key" });
    }
    const deviceId = rows[0].id;

    // Accept the long field names too, so the /api/telemetry alias keeps working.
    const pick = (...names) =>
      names.map((n) => b[n]).find((v) => v !== undefined);
    const v = {
      voltage: pick("voltage"),
      current: pick("current", "current_amps"),
      power: pick("power", "active_power_watts"),
      energy: pick("energy", "total_kwh"),
    };
    for (const [name, val] of Object.entries(v)) {
      if (
        typeof val !== "number" ||
        !isFinite(val) ||
        val < 0 ||
        val > LIMITS[name]
      )
        return res
          .status(400)
          .json({
            error:
              "Required numbers: voltage, current, power, energy (>= 0, within sensor range)",
          });
    }

    const now = Date.now();
    if (now - (lastAccepted.get(deviceId) || 0) < MIN_GAP_MS) {
      res.set("Retry-After", "2");
      return res.status(429).json({ error: "Sending too fast" });
    }
    lastAccepted.set(deviceId, now);

    await db.execute(
      `INSERT INTO sensor_readings (device_id, voltage, current_amps, active_power_watts, total_kwh)
       VALUES (?, ?, ?, ?, ?)`,
      [deviceId, v.voltage, v.current, v.power, v.energy],
    );
    await db.execute(
      "UPDATE devices SET last_seen = NOW(), status = 'online' WHERE id = ?",
      [deviceId],
    );

    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("ingest failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
}
router.post("/", ingest);

// ---------------------------------------------------------------------------
// POST /api/device/power  {mains: true|false}   (ESP32, x-api-key)
// The meter reports whether its PZEM is still answering, so Online/Offline follows the main supply
// and not the Wi-Fi. mains:false -> status 'mains_off' (shown Offline at once); the next good reading
// posted to /api/sensor-data sets it back to 'online'.
// ---------------------------------------------------------------------------
deviceRouter.post("/power", deviceAuth, async (req, res) => {
  try {
    const mains = (req.body || {}).mains;
    if (typeof mains !== "boolean")
      return res.status(400).json({ error: "mains must be true or false" });
    await db.execute(
      "UPDATE devices SET last_seen = NOW(), status = ? WHERE id = ?",
      [mains ? "online" : "mains_off", req.device.id],
    );
    res.json({ ok: true });
  } catch (err) {
    console.error("power report failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ---------------------------------------------------------------------------
// Helpers (Philippine calendar math on a UTC-shifted Date; read with getUTC*)
// ---------------------------------------------------------------------------
const ymd = (d) => d.toISOString().slice(0, 10);
const sqlUtc = (ms) =>
  new Date(ms).toISOString().slice(0, 19).replace("T", " ");

// ---------------------------------------------------------------------------
// GET /api/sensor-data/summary  (auth optional; guests get zeros)
// Days older than RAW_SUMMARY_DAYS come from daily_usage (rollup, see services/retention.js);
// the most recent days are computed from raw readings and override the rollup.
// ---------------------------------------------------------------------------
// PZEM kWh measured after `atMs` (when the user typed a meter reading): whole PH days after that day from the
// per-day map, plus the rest of that day (raw readings while they are kept, otherwise a share of the day's total).
async function kwhSinceReading(userId, atMs, perDay) {
  const phDay = (ms) => new Date(ms + PH_OFFSET_MS).toISOString().slice(0, 10);
  const curDay = phDay(atMs);
  let total = 0;
  for (const [day, v] of perDay) if (day > curDay) total += v;

  const dayEndMs = Date.parse(curDay + "T00:00:00Z") - PH_OFFSET_MS + 86400000;
  const keepDays = Number(process.env.RETENTION_DAYS) || 14;
  if (curDay >= phDay(Date.now() - keepDays * 86400000)) {
    const [r] = await db.execute(
      `SELECT SUM(delta) AS kwh FROM (
         SELECT sr.recorded_at AS rec,
                GREATEST(sr.total_kwh - LAG(sr.total_kwh) OVER (
                  PARTITION BY sr.device_id ORDER BY sr.recorded_at, sr.id), 0) AS delta
         FROM sensor_readings sr
         JOIN devices d ON d.id = sr.device_id
         WHERE d.user_id = ? AND sr.recorded_at >= ? AND sr.recorded_at < ?
       ) x WHERE delta IS NOT NULL AND rec > ?`,
      [userId, sqlUtc(atMs - 600000), sqlUtc(dayEndMs), sqlUtc(atMs)],
    );
    total += Number(r[0] && r[0].kwh) || 0;
  } else {
    total += (perDay.get(curDay) || 0) * Math.max(dayEndMs - atMs, 0) / 86400000;
  }
  return total;
}

async function computeSummary(userId) {
  {
    const defaultRate = await meralcoRate(); // Meralco's current rate, 2 decimals
    let rate = defaultRate,
      rateCustom = false,
      rateSource = "meralco", // "custom" (set by the user) | "bill" (from the last bill) | "meralco"
      cycleInfo = null,
      currency = "₱";
    const perDay = new Map(); // 'YYYY-MM-DD' (PH) -> kWh
    const perHour = new Map(); // 'YYYY-MM-DD HH' (PH) -> kWh, last ~24 h
    let livePower = null; // last known watts: stays on screen after the meter goes offline
    let liveOnline = false; // true only while that reading is fresh
    let liveAt = null; // when that reading arrived (ms)

    const ph = new Date(Date.now() + PH_OFFSET_MS);
    const y = ph.getUTCFullYear(),
      m = ph.getUTCMonth(),
      dom = ph.getUTCDate();
    // "This month" = the Meralco billing cycle (26th to 25th), not the calendar month.
    const today = billCycle.phToday();
    const curCycle = billCycle.cycleOf(today);

    if (userId) {
      const [t] = await db.execute(
        "SELECT rate_per_kwh, currency, use_custom FROM tariff_settings WHERE user_id = ?",
        [userId],
      );
      if (t.length) {
        currency = SYMBOLS[t[0].currency] || t[0].currency;
        if (Number(t[0].use_custom) === 1) {
          rate = Number(t[0].rate_per_kwh) || defaultRate;
          rateCustom = true;
          rateSource = "custom";
        }
      }

      const fromDay = billCycle.shift(curCycle, -5).start; // first day shown (PH date): start of the 6th cycle back
      const rawFromDay = ymd(new Date(Date.UTC(y, m, dom - RAW_SUMMARY_DAYS))); // raw readings cover this day onward
      // One extra day of raw rows so the first delta of rawFromDay is not lost.
      const scanFromUtc =
        Date.UTC(y, m, dom - RAW_SUMMARY_DAYS - 1) - PH_OFFSET_MS;

      // Older days: pre-computed rollup.
      const [old] = await db.execute(
        `SELECT DATE_FORMAT(du.day, '%Y-%m-%d') AS day, SUM(du.kwh) AS kwh
         FROM daily_usage du JOIN devices d ON d.id = du.device_id
         WHERE d.user_id = ? AND du.day >= ? AND du.day < ?
         GROUP BY du.day`,
        [userId, fromDay, rawFromDay],
      );
      for (const r of old) perDay.set(r.day, Number(r.kwh) || 0);

      // Recent days: daily kWh = sum of positive deltas between consecutive cumulative readings.
      const [days] = await db.execute(
        `SELECT day, SUM(delta) AS kwh FROM (
           SELECT DATE_FORMAT(DATE_ADD(sr.recorded_at, INTERVAL 8 HOUR), '%Y-%m-%d') AS day,
                  GREATEST(sr.total_kwh - LAG(sr.total_kwh) OVER (
                    PARTITION BY sr.device_id ORDER BY sr.recorded_at, sr.id), 0) AS delta
           FROM sensor_readings sr
           JOIN devices d ON d.id = sr.device_id
           WHERE d.user_id = ? AND sr.recorded_at >= ?
         ) x WHERE delta IS NOT NULL AND day >= ? GROUP BY day`,
        [userId, sqlUtc(scanFromUtc), rawFromDay],
      );
      for (const r of days) perDay.set(r.day, Number(r.kwh) || 0);

      // Hourly kWh for the last 24 h (same delta method; 2 extra hours so the first hour's delta is kept).
      const [hrs] = await db.execute(
        `SELECT hr, SUM(delta) AS kwh FROM (
           SELECT DATE_FORMAT(DATE_ADD(sr.recorded_at, INTERVAL 8 HOUR), '%Y-%m-%d %H') AS hr,
                  GREATEST(sr.total_kwh - LAG(sr.total_kwh) OVER (
                    PARTITION BY sr.device_id ORDER BY sr.recorded_at, sr.id), 0) AS delta
           FROM sensor_readings sr
           JOIN devices d ON d.id = sr.device_id
           WHERE d.user_id = ? AND sr.recorded_at >= NOW() - INTERVAL 26 HOUR
         ) x WHERE delta IS NOT NULL GROUP BY hr`,
        [userId],
      );
      for (const r of hrs) perHour.set(r.hr, Number(r.kwh) || 0);

      const [live] = await db.execute(
        `SELECT sr.active_power_watts AS w, UNIX_TIMESTAMP(sr.recorded_at) * 1000 AS at_ms,
                TIMESTAMPDIFF(SECOND, sr.recorded_at, NOW()) AS age_s
         FROM sensor_readings sr
         JOIN devices d ON d.id = sr.device_id
         WHERE d.user_id = ?
         ORDER BY sr.recorded_at DESC, sr.id DESC LIMIT 1`,
        [userId],
      );
      if (live.length) {
        livePower = Number(live[0].w);
        liveAt = Number(live[0].at_ms);
        liveOnline = Number(live[0].age_s) <= ONLINE_WINDOW_SEC;
      }

      // Meter-reading cycle (dashboard > Meter reading): typed readings + PZEM kWh since the last one.
      try {
        const row = await meterCycle.get(userId);
        if (row) {
          const since = await kwhSinceReading(userId, row.curAtMs, perDay);
          cycleInfo = meterCycle.compute(row, { sinceKwh: since });
          if (!rateCustom && cycleInfo.yourRate) {
            rate = cycleInfo.yourRate;
            rateSource = "bill";
          }
        }
      } catch (err) {
        console.error("meter cycle failed:", err.message);
      }
    }

    const hourly = [];
    for (let i = 23; i >= 0; i--) {
      const t = new Date(ph.getTime() - i * 3600000);
      const hh = String(t.getUTCHours()).padStart(2, "0");
      hourly.push({ label: `${hh}:00`, value: perHour.get(`${ymd(t)} ${hh}`) || 0 });
    }
    // Six billing cycles, oldest first, each named by the month it ends in (26 Oct - 25 Nov = "Nov").
    const monthly = [];
    for (let i = 5; i >= 0; i--) {
      const c = billCycle.shift(curCycle, -i);
      let sum = 0;
      for (const [k, v] of perDay) if (k >= c.start && k <= c.end) sum += v;
      monthly.push({ label: MONTHS[Number(c.end.slice(5, 7)) - 1], value: sum });
    }

    // With a meter-reading cycle, "this month" is that cycle (typed readings + PZEM since); otherwise the default
    // 26th-to-25th cycle measured by the PZEM alone.
    const monthKwh = cycleInfo ? cycleInfo.kwhThisMonth : monthly[5].value;
    monthly[5].value = monthKwh;
    const daysElapsed = billCycle.diffDays(today, curCycle.start) + 1; // today counts as a day
    const projectedKwh = cycleInfo ? cycleInfo.projectedKwh : (monthKwh / daysElapsed) * curCycle.days;
    const cycleRange = cycleInfo
      ? { start: billCycle.addDays(cycleInfo.prevDate, 1), end: cycleInfo.nextDate, source: "reading" }
      : { start: curCycle.start, end: curCycle.end, source: "default" };
    // Daily chart = the billing cycle in progress, from its first day to its last. Days that have not happened
    // yet are null (not drawn), so the line starts at the left edge and fills in as the cycle goes on.
    const daily = [];
    const cycleDays = Math.min(Math.max(billCycle.diffDays(cycleRange.end, cycleRange.start) + 1, 1), 62);
    for (let i = 0; i < cycleDays; i++) {
      const day = billCycle.addDays(cycleRange.start, i);
      daily.push({
        label: `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`,
        value: day <= today ? perDay.get(day) || 0 : null,
      });
    }
    return {
      rate,
      rateCustom,
      rateSource,
      cycle: cycleInfo,
      billCycle: cycleRange,
      defaultRate,
      currency,
      monthKwh,
      projectedKwh,
      bill: monthKwh * rate,
      projectedBill: projectedKwh * rate,
      todayKwh: perDay.get(ymd(ph)) || 0,
      livePower,
      liveOnline,
      liveAt,
      hourly,
      daily,
      monthly,
    };
  }
}

router.get("/summary", requireAuth.optional, async (req, res) => {
  try {
    res.json(await computeSummary(req.user ? req.user.id : null));
  } catch (err) {
    console.error("summary failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/sensor-data/history?minutes=60  (auth optional; guests get zeros)
// Average watts per time bucket -> { minutes, bucketMinutes, points:[{label,value}] }
// Bucket = 1 min, widened so a range never exceeds ~120 points. Empty buckets = 0.
// Labels are HH:MM Philippine time. Shaped for drawTrend() in public/js/charts.js.
// Reads raw rows only, so ranges beyond RETENTION_DAYS are not a concern (max is 24 h).
// ---------------------------------------------------------------------------
router.get("/history", requireAuth.optional, async (req, res) => {
  try {
    let minutes = parseInt(req.query.minutes, 10);
    if (!Number.isFinite(minutes)) minutes = 60;
    minutes = Math.min(1440, Math.max(5, minutes));
    const bucketMin = minutes <= 120 ? 1 : Math.ceil(minutes / 120);
    const bucketSec = bucketMin * 60;
    const nowSec = Math.floor(Date.now() / 1000);
    const first = Math.floor((nowSec - minutes * 60) / bucketSec);
    const last = Math.floor(nowSec / bucketSec);

    const avg = new Map(); // bucket index -> average watts
    if (req.user) {
      const [rows] = await db.execute(
        `SELECT FLOOR(UNIX_TIMESTAMP(sr.recorded_at) / ?) AS b, AVG(sr.active_power_watts) AS w
         FROM sensor_readings sr
         JOIN devices d ON d.id = sr.device_id
         WHERE d.user_id = ? AND sr.recorded_at >= NOW() - INTERVAL ? MINUTE
         GROUP BY b`,
        [bucketSec, req.user.id, minutes + bucketMin],
      );
      for (const r of rows) avg.set(Number(r.b), Number(r.w) || 0);
    }

    const pad = (n) => String(n).padStart(2, "0");
    const points = [];
    for (let b = first; b <= last; b++) {
      const t = new Date(b * bucketSec * 1000 + PH_OFFSET_MS);
      points.push({
        label: `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}`,
        value: Math.round((avg.get(b) || 0) * 10) / 10,
      });
    }
    res.json({ minutes, bucketMinutes: bucketMin, points });
  } catch (err) {
    console.error("history failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/sensor-data/latest  (auth) -> { latest: {...} | null }
// ---------------------------------------------------------------------------
router.get("/latest", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.execute(
      `SELECT d.mac, sr.voltage, sr.current_amps, sr.active_power_watts, sr.total_kwh,
              UNIX_TIMESTAMP(sr.recorded_at) * 1000 AS at_ms
       FROM sensor_readings sr JOIN devices d ON d.id = sr.device_id
       WHERE d.user_id = ? ORDER BY sr.recorded_at DESC, sr.id DESC LIMIT 1`,
      [req.user.id],
    );
    if (!rows.length) return res.json({ latest: null });
    const r = rows[0];
    res.json({
      latest: {
        deviceId: r.mac,
        voltage: Number(r.voltage),
        current: Number(r.current_amps),
        power: Number(r.active_power_watts),
        energy: Number(r.total_kwh),
        at: Number(r.at_ms),
      },
    });
  } catch (err) {
    console.error("latest failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/device/status  (auth optional)  one device per user is assumed
// Age is computed in SQL so the server's own timezone never matters.
// ---------------------------------------------------------------------------
deviceRouter.get("/status", requireAuth.optional, async (req, res) => {
  const out = {
    state: "offline",
    online: false,
    reason: null, // "mains_off" while the meter reports the main supply is cut
    deviceId: null,
    lastSeen: null,
    serverTime: Date.now(),
  };
  try {
    if (req.user) {
      const [rows] = await db.execute(
        `SELECT mac, status, UNIX_TIMESTAMP(last_seen) * 1000 AS seen_ms,
                TIMESTAMPDIFF(SECOND, last_seen, NOW()) AS age_s
         FROM devices WHERE user_id = ? ORDER BY last_seen DESC, id LIMIT 1`,
        [req.user.id],
      );
      if (rows.length) {
        const r = rows[0];
        out.deviceId = r.mac;
        out.lastSeen = r.seen_ms === null ? null : Number(r.seen_ms);
        const fresh = r.age_s !== null && Number(r.age_s) <= ONLINE_WINDOW_SEC;
        const mainsOff = r.status === "mains_off";
        out.online = fresh && !mainsOff;
        if (mainsOff) out.reason = "mains_off";
        out.state = out.online ? "online" : "offline";
      }
    }
    res.json(out);
  } catch (err) {
    console.error("status failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = { router, deviceRouter, ingest, computeSummary };
