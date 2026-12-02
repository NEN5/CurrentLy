// STATIC monthly bill log for CurrentLy (finished bills, not live readings).
// Writes the real October and November 2026 bills into the EXISTING `monthly_bills` table (period 'YYYY-MM', kwh, rate, amount, currency, is_test).
// It does not create or alter any table, and does not touch sensor_readings / daily_usage / devices.
//
//   node seed-bill-log.js --email user1@gmail.com           write (re-running updates the same rows)
//   node seed-bill-log.js --email user1@gmail.com --clear   remove the invented Jan-Sep 2026 rows written by an earlier version
//   node seed-bill-log.js --dry                             print the rows only, no database needed
//
// October 2026 is the REAL Meralco bill (26 Sep - 25 Oct 2026): 6,322 -> 6,492 = 170 kWh,
// PHP 15.08/kWh. `amount` is the RAW bill the way the app computes it: round2(kwh x rate) =
// PHP 2,563.60, with no fees or charge breakdown (the printed Total Amount Due, 2,563.97, differs only
// by the rounding of the printed rate). It is stored with is_test = 0.
// November 2026 is the REAL bill for 26 Oct - 25 Nov 2026: 6,492 -> 6,644 = 152 kWh at PHP 15.59/kWh,
// raw amount round2(152 x 15.59) = PHP 2,369.68 (printed Total Amount Due 2,369.89).
// NOTE: this replaces the app's own calendar-November row for the account (its meter total for 1-30 Nov);
// the underlying daily_usage rows are untouched, so that figure can still be recomputed.
// Bill month = the month the bill is dated (the bill period ends on the 25th).

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);

const DRY = has("--dry");
const CLEAR = has("--clear");
const EMAIL = val("--email", "user1@gmail.com");
const YEAR = 2026;

// kwh and rate are the real figures printed on the bill.
const MONTHS = [
  { m: 10, kwh: 170, rate: 15.08, real: true }, // real bill: 26 Sep - 25 Oct 2026
  { m: 11, kwh: 152, rate: 15.59, real: true }, // real bill: 26 Oct - 25 Nov 2026
];

// Invented rows an earlier version of this script wrote (is_test = 1). --clear removes only these.
const INVENTED = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((m) => `${YEAR}-${String(m).padStart(2, "0")}`);

const buildRows = () =>
  MONTHS.map(({ m, kwh, rate, real }) => ({
    period: `${YEAR}-${String(m).padStart(2, "0")}`,
    kwh,
    rate,
    amount: Math.round(kwh * rate * 100) / 100, // same formula as services/monthlyBills.js
    currency: "₱",
    is_test: real ? 0 : 1, // real bills are not flagged as test
  }));

function show(rows) {
  console.log("period    kWh    rate   amount");
  for (const x of rows)
    console.log(`${x.period}  ${String(x.kwh).padStart(4)}  ${x.rate.toFixed(2)}  ${x.amount.toFixed(2).padStart(8)}${x.is_test ? "" : "   <- real bill"}`);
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

    for (const x of rows) {
      await db.execute(
        `INSERT INTO monthly_bills (user_id, period, kwh, rate, amount, currency, is_test)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE kwh = VALUES(kwh), rate = VALUES(rate), amount = VALUES(amount),
                                 currency = VALUES(currency), is_test = VALUES(is_test)`,
        [user.id, x.period, x.kwh, x.rate, x.amount, x.currency, x.is_test],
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