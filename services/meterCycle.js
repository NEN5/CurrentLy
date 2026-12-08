// Meter-reading cycle: the user types the reading from their last Meralco bill and the reading they see on
// the meter now. The difference is "kWh this month" at that moment; after that the PZEM's own kWh is added
// on top, so the number keeps moving until the next bill.
//
//   kWh this month = (current reading - previous reading)  +  PZEM kWh measured since the current reading
//
// One active cycle per account (table meter_cycles, created on first use like monthly_bills). Typing a newer
// "current reading" re-syncs the cycle; typing a new "previous reading" (a new bill arrived) starts the next one.
// If the last bill's amount and kWh are given, "your rate" = amount / kWh (what Meralco prints as
// "Your rate this month") and that finished bill is also saved to monthly_bills.
const db = require("../data/db");
const billCycle = require("./billCycle");

const PH_OFFSET_MS = 8 * 3600 * 1000; // Philippine time = UTC+8 (no DST)
const DAY_MS = 86400000;
const MAX_RATE = 100; // same guard as routes/tariff.js
const MAX_KWH = 5000; // sanity limit for one billing cycle of a household

const round2 = (n) => Math.round(n * 100) / 100;
const dateOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
const phDayStartMs = (ymd) => Date.parse(ymd + "T00:00:00Z") - PH_OFFSET_MS;
const phToday = () => new Date(Date.now() + PH_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (ymd, n) => new Date(Date.parse(ymd + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);

// With no next reading date typed, the next one is the next reading day (25th) after the previous reading.
const defaultNextDate = (prevDate) => billCycle.cycleOf(addDays(prevDate, 1)).end;

let table = null;
function ensureTable() {
  if (!table)
    table = db
      .execute(
        `CREATE TABLE IF NOT EXISTS meter_cycles (
           user_id int NOT NULL,
           prev_reading decimal(12,2) NOT NULL,
           prev_date date NOT NULL,
           next_date date DEFAULT NULL,
           cur_reading decimal(12,2) NOT NULL,
           cur_at_ms bigint NOT NULL,
           bill_amount decimal(10,2) DEFAULT NULL,
           bill_kwh decimal(10,3) DEFAULT NULL,
           your_rate decimal(8,2) DEFAULT NULL,
           updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           PRIMARY KEY (user_id),
           CONSTRAINT fk_mc_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
         )`,
      )
      .catch((err) => {
        table = null;
        console.error("meter_cycles table:", err.message);
        throw err;
      });
  return table;
}

// The account's active cycle, or null.
async function get(userId) {
  await ensureTable();
  const [rows] = await db.execute(
    `SELECT prev_reading, DATE_FORMAT(prev_date, '%Y-%m-%d') AS prev_date,
            DATE_FORMAT(next_date, '%Y-%m-%d') AS next_date,
            cur_reading, cur_at_ms, bill_amount, bill_kwh, your_rate
     FROM meter_cycles WHERE user_id = ?`,
    [userId],
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    prevReading: Number(r.prev_reading),
    prevDate: r.prev_date,
    nextDate: r.next_date || defaultNextDate(r.prev_date),
    curReading: Number(r.cur_reading),
    curAtMs: Number(r.cur_at_ms),
    billAmount: r.bill_amount === null ? null : Number(r.bill_amount),
    billKwh: r.bill_kwh === null ? null : Number(r.bill_kwh),
    yourRate: r.your_rate === null ? null : Number(r.your_rate),
  };
}

// Validates the request body. Returns { error } or { value } (all numbers / strings normalised).
function validate(body, nowMs = Date.now()) {
  const b = body || {};
  const num = (v) => (v === undefined || v === null || v === "" ? NaN : Number(v));

  const prevReading = num(b.prevReading),
    curReading = num(b.curReading);
  if (!isFinite(prevReading) || prevReading < 0) return { error: "Enter the previous reading from your last bill." };
  if (!isFinite(curReading) || curReading < 0) return { error: "Enter the reading on your meter now." };
  if (curReading < prevReading) return { error: "The current reading can't be lower than the previous reading." };
  if (curReading - prevReading > MAX_KWH) return { error: `That is more than ${MAX_KWH} kWh. Check both readings.` };

  const prevDate = String(b.prevDate || "");
  if (!dateOk(prevDate)) return { error: "Enter the date of the previous reading (the bill's meter reading date)." };
  if (prevDate > phToday()) return { error: "The previous reading date can't be in the future." };

  let nextDate = b.nextDate ? String(b.nextDate) : defaultNextDate(prevDate);
  if (!dateOk(nextDate)) return { error: "The next reading date isn't a valid date." };
  if (nextDate <= prevDate || nextDate > addDays(prevDate, 62))
    return { error: "The next reading date should be after the previous one, within about two months." };

  const curAtMs = b.curAtMs === undefined || b.curAtMs === null || b.curAtMs === "" ? nowMs : Number(b.curAtMs);
  if (!isFinite(curAtMs)) return { error: "The time of the current reading isn't valid." };
  if (curAtMs > nowMs + 5 * 60000) return { error: "The time of the current reading can't be in the future." };
  if (curAtMs < phDayStartMs(prevDate)) return { error: "The current reading can't be older than the previous reading date." };

  // Optional: the last bill's amount due and kWh, which give "your rate".
  const hasAmount = !(b.billAmount === undefined || b.billAmount === null || b.billAmount === "");
  const hasKwh = !(b.billKwh === undefined || b.billKwh === null || b.billKwh === "");
  let billAmount = null,
    billKwh = null,
    yourRate = null;
  if (hasAmount || hasKwh) {
    billAmount = num(b.billAmount);
    billKwh = num(b.billKwh);
    if (!hasAmount || !hasKwh) return { error: "To get your rate, fill in both the last bill's amount due and its kWh." };
    if (!isFinite(billAmount) || billAmount <= 0 || billAmount > 1000000) return { error: "Enter the amount due on your last bill." };
    if (!isFinite(billKwh) || billKwh <= 0 || billKwh > MAX_KWH) return { error: "Enter the kWh used on your last bill." };
    yourRate = round2(billAmount / billKwh);
    if (yourRate <= 0 || yourRate > MAX_RATE) return { error: "That amount and kWh give a rate that looks wrong. Check both." };
    billAmount = round2(billAmount);
    billKwh = Math.round(billKwh * 1000) / 1000;
  }

  return { value: { prevReading, prevDate, nextDate, curReading, curAtMs: Math.round(curAtMs), billAmount, billKwh, yourRate } };
}

// Saves (replaces) the account's cycle. If the last bill's figures were given, that finished bill is also
// written to the Monthly bill log (period = the month the bill is dated = the previous reading date's month).
async function save(userId, v, currency = "₱") {
  await ensureTable();
  await db.execute(
    `INSERT INTO meter_cycles (user_id, prev_reading, prev_date, next_date, cur_reading, cur_at_ms, bill_amount, bill_kwh, your_rate)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE prev_reading = VALUES(prev_reading), prev_date = VALUES(prev_date),
       next_date = VALUES(next_date), cur_reading = VALUES(cur_reading), cur_at_ms = VALUES(cur_at_ms),
       bill_amount = VALUES(bill_amount), bill_kwh = VALUES(bill_kwh), your_rate = VALUES(your_rate)`,
    [userId, v.prevReading, v.prevDate, v.nextDate, v.curReading, v.curAtMs, v.billAmount, v.billKwh, v.yourRate],
  );

  let logged = null;
  if (v.yourRate !== null) {
    const bills = require("./monthlyBills");
    await bills.ensureTable();
    const period = v.prevDate.slice(0, 7);
    // The finished bill ended at the "previous reading" typed here, and began billKwh before it.
    const endR = round2(v.prevReading),
      startR = round2(v.prevReading - v.billKwh);
    // raw amount the way the app computes it: kWh x rate
    await db.execute(
      `INSERT INTO monthly_bills (user_id, period, kwh, rate, amount, currency, is_test)
       VALUES (?, ?, ?, ?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE kwh = VALUES(kwh), rate = VALUES(rate), amount = VALUES(amount),
                               currency = VALUES(currency), is_test = 0`,
      [userId, period, v.billKwh, v.yourRate, round2(v.billKwh * v.yourRate), currency],
    );
    if (bills.readingsEnabled())
      await db.execute("UPDATE monthly_bills SET prev_reading = ?, cur_reading = ? WHERE user_id = ? AND period = ?", [
        startR >= 0 ? startR : null,
        endR,
        userId,
        period,
      ]);
    logged = period;
  }
  return { loggedPeriod: logged };
}

async function clear(userId) {
  await ensureTable();
  const [r] = await db.execute("DELETE FROM meter_cycles WHERE user_id = ?", [userId]);
  return { removed: r.affectedRows };
}

// Pure maths. `sinceKwh` = PZEM kWh measured after the current reading was typed.
function compute(c, { sinceKwh, nowMs = Date.now() }) {
  const baseKwh = c.curReading - c.prevReading;
  const since = Math.max(Number(sinceKwh) || 0, 0);
  const kwhThisMonth = baseKwh + since;
  const estReading = c.curReading + since;

  // The previous reading was taken some time on prevDate; use the middle of that PH day.
  const prevMs = phDayStartMs(c.prevDate) + DAY_MS / 2;
  const nextMs = phDayStartMs(c.nextDate) + DAY_MS / 2;
  const daysElapsed = Math.max((nowMs - prevMs) / DAY_MS, 1);
  const daysLeft = Math.max((nextMs - nowMs) / DAY_MS, 0);
  const perDay = kwhThisMonth / daysElapsed;
  const projectedKwh = kwhThisMonth + perDay * daysLeft;

  return {
    prevReading: c.prevReading,
    prevDate: c.prevDate,
    nextDate: c.nextDate,
    curReading: c.curReading,
    curAtMs: c.curAtMs,
    billAmount: c.billAmount,
    billKwh: c.billKwh,
    yourRate: c.yourRate,
    baseKwh,
    sinceKwh: since,
    kwhThisMonth,
    estReading,
    daysLeft: Math.ceil(daysLeft),
    projectedKwh,
  };
}

module.exports = { ensureTable, get, validate, save, clear, compute, addDays, phToday };
