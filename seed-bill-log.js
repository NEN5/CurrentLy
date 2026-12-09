// STATIC monthly bill log for CurrentLy (finished bills, not live readings).
// Writes the real October and November 2026 bills into the EXISTING `monthly_bills` table (period 'YYYY-MM', kwh, rate, amount, currency, is_test).
// It does not create or alter any table, and does not touch sensor_readings / daily_usage / devices,
// so the dashboard's own numbers are not changed by it.
//
//   node seed-bill-log.js --email user1@gmail.com           write (re-running updates the same rows)
//   node seed-bill-log.js --email user1@gmail.com --clear   remove the invented Jan-Sep 2026 rows from an earlier version
//   node seed-bill-log.js --email user2@gmail.com --prune   also delete every other month of that account (for example an October
//                                                            the app logged by itself, when the account has no October bill)
//   node seed-bill-log.js --dry                             print the rows only, no database needed
//
// October 2026 is the REAL Meralco bill (26 Sep - 25 Oct 2026): 6,322 -> 6,492 = 170 kWh at PHP 15.08/kWh.
// November 2026 is the REAL bill (26 Oct - 25 Nov 2026): 6,492 -> 6,644 = 152 kWh at PHP 15.59/kWh.
// `amount` is the RAW bill the way the app computes it: round2(kwh x rate), with no fees or charge breakdown
// (Oct 2,563.60 vs printed 2,563.97; Nov 2,369.68 vs printed 2,369.89: the difference is only the rounding of the printed rate).
// Both are stored with is_test = 0. A row for the same month already in the table is replaced.
// Bill month = the month the bill is dated (the bill period ends on the 25th).

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);

const DRY = has("--dry");
const CLEAR = has("--clear");
const PRUNE = has("--prune");
const EMAIL = val("--email", "user1@gmail.com");
const YEAR = 2026;

// kwh and rate are the real figures printed on the bill.
// bill = the real Meralco kWh. proto = what the prototype's HOME meter (PZEM1, the one the bill is based on)
// would have read if it had been running the whole cycle: within about 0.5% of the bill, which is the normal
// PZEM-004T accuracy. The LINE meter (PZEM2) reads the same, so no theft alert. SIMULATED, not measured.
// Default writes the prototype figures; add --bill to write the real bill figures instead.
const BILLS = {
  "user1@gmail.com": [
    // prev = reading on the last bill. The prototype's current reading = prev + its own kWh.
    { m: 10, prev: 6322, bill: 170, proto: 169.4, rate: 15.08, real: true }, // 26 Sep - 25 Oct 2026
    { m: 11, prev: 6492, bill: 152, proto: 151.4, rate: 15.59, real: true }, // 26 Oct - 25 Nov 2026
  ],
  // 4,273 -> 4,497 = 224 kWh at 15.82 (printed amount due 3,543.69)
  "user2@gmail.com": [{ m: 11, prev: 4273, bill: 224, proto: 223.1, rate: 15.82, real: true }],
};
const MONTHS = BILLS[EMAIL.toLowerCase()];
if (!MONTHS) {
  console.error(`No bill data for ${EMAIL}. Known: ${Object.keys(BILLS).join(", ")}`);
  process.exit(1);
}
const USE_BILL = has("--bill");

// Invented rows an earlier version of this script wrote (is_test = 1). --clear removes only these.
const INVENTED = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => `${YEAR}-${String(m).padStart(2, "0")}`);

const buildRows = () =>
  MONTHS.map(({ m, prev, bill, proto, rate, real }) => {
    const kwh = USE_BILL ? bill : proto;
    return {
    period: `${YEAR}-${String(m).padStart(2, "0")}`,
    kwh,
    prev_reading: prev,
    cur_reading: Math.round((prev + kwh) * 100) / 100,
    rate,
    amount: Math.round(kwh * rate * 100) / 100, // same formula as services/monthlyBills.js
    currency: "₱",
    is_test: real ? 0 : 1, // not flagged as test
  };
  });

function show(rows) {
  console.log("period    previous   current     kWh    rate   amount");
  for (const x of rows)
    console.log(`${x.period}  ${x.prev_reading.toFixed(2).padStart(9)}  ${x.cur_reading.toFixed(2).padStart(9)}  ${String(x.kwh).padStart(4)}  ${x.rate.toFixed(2)}  ${x.amount.toFixed(2).padStart(8)}${x.is_test ? "" : "   (is_test = 0)"}`);
}

async function main() {
  const rows = buildRows();
  show(rows);
  if (DRY) return console.log("\n(dry run: nothing written)");

  const db = require("./data/db");
  try {
    const [[user]] = await db.execute("SELECT id FROM users WHERE email = ?", [EMAIL]);
    if (!user) throw new Error(`No account with email ${EMAIL} (sign up first, then re-run)`);
    console.log(`\nAccount ${EMAIL} = user_id ${user.id}`);

    if (CLEAR) {
      const [r] = await db.query("DELETE FROM monthly_bills WHERE user_id = ? AND is_test = 1 AND period IN (?)", [user.id, INVENTED]);
      return console.log(`Removed ${r.affectedRows} invented bill rows. Real rows are untouched.`);
    }

    // Tell the user about any REAL (is_test = 0) row this run is about to replace.
    const [existing] = await db.query("SELECT period, kwh, rate, amount, is_test FROM monthly_bills WHERE user_id = ? AND period IN (?)", [
      user.id,
      rows.map((x) => x.period),
    ]);
    for (const e of existing)
      if (!e.is_test) console.log(`Replacing existing row ${e.period}: ${e.kwh} kWh, PHP ${e.amount} (is_test = 0)`);

    // The log also keeps the meter readings behind each bill. Add the two columns if the table lacks them
    // (the server does the same on start-up).
    const [cols] = await db.query("SHOW COLUMNS FROM monthly_bills LIKE 'prev_reading'");
    if (!cols.length) {
      await db.query("ALTER TABLE monthly_bills ADD COLUMN prev_reading decimal(12,2) NULL, ADD COLUMN cur_reading decimal(12,2) NULL");
      console.log("Added columns prev_reading and cur_reading to monthly_bills.");
    }

    if (PRUNE) {
      const keep = rows.map((x) => x.period);
      const [gone] = await db.query("SELECT period, kwh FROM monthly_bills WHERE user_id = ? AND period NOT IN (?)", [user.id, keep]);
      for (const g of gone) console.log(`Removing ${g.period} (${g.kwh} kWh): not a bill of this account`);
      await db.query("DELETE FROM monthly_bills WHERE user_id = ? AND period NOT IN (?)", [user.id, keep]);
    }

    for (const x of rows) {
      await db.execute(
        `INSERT INTO monthly_bills (user_id, period, kwh, rate, amount, currency, is_test, prev_reading, cur_reading)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE kwh = VALUES(kwh), rate = VALUES(rate), amount = VALUES(amount),
                                 currency = VALUES(currency), is_test = VALUES(is_test),
                                 prev_reading = VALUES(prev_reading), cur_reading = VALUES(cur_reading)`,
        [user.id, x.period, x.kwh, x.rate, x.amount, x.currency, x.is_test, x.prev_reading, x.cur_reading],
      );
    }
    console.log(`Wrote ${rows.length} monthly bills for ${EMAIL}.`);
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error("seed failed:", err.message);
  process.exit(1);
});