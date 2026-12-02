// STATIC monthly bill log for CurrentLy (finished bills, not live readings).
// Writes Jan-Oct 2026 into the EXISTING `monthly_bills` table (period 'YYYY-MM', kwh, rate, amount, currency, is_test).
// It does not create or alter any table, and does not touch sensor_readings / daily_usage / devices.
//
//   node seed-bill-log.js --email user1@gmail.com           write (re-running updates the same rows)
//   node seed-bill-log.js --email user1@gmail.com --clear   remove the invented rows (is_test = 1, Jan-Sep 2026)
//   node seed-bill-log.js --dry                             print the rows only, no database needed
//
// October 2026 is the REAL Meralco bill (26 Sep - 25 Oct 2026): 6,322 -> 6,492 = 170 kWh,
// PHP 15.08/kWh. `amount` is the RAW bill the way the app computes it: round2(kwh x rate) =
// PHP 2,563.60, with no fees or charge breakdown (the printed Total Amount Due, 2,563.97, differs only
// by the rounding of the printed rate). It is stored with is_test = 0.
// Jan-Sep: kWh comes from the consumption chart printed on that bill (2026 bars); the rate and
// amount for those months are INVENTED and flagged is_test = 1.
// Bill month = the month the bill is dated (the bill period ends on the 25th).

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);

const DRY = has("--dry");
const CLEAR = has("--clear");
const EMAIL = val("--email", "user1@gmail.com");
const YEAR = 2026;

// kwh = chart 2026 bars; rate = all-in PHP/kWh (only Oct is the real printed figure).
const MONTHS = [
  { m: 1, kwh: 130, rate: 14.62 },
  { m: 2, kwh: 114, rate: 14.35 },
  { m: 3, kwh: 158, rate: 14.88 },
  { m: 4, kwh: 190, rate: 15.21 },
  { m: 5, kwh: 183, rate: 15.47 },
  { m: 6, kwh: 196, rate: 15.3 },
  { m: 7, kwh: 185, rate: 14.96 },
  { m: 8, kwh: 181, rate: 15.12 },
  { m: 9, kwh: 174, rate: 14.84 },
  { m: 10, kwh: 170, rate: 15.08, real: true }, // real bill: real kWh and rate from the printed bill
];

const buildRows = () =>
  MONTHS.map(({ m, kwh, rate, real }) => ({
    period: `${YEAR}-${String(m).padStart(2, "0")}`,
    kwh,
    rate,
    amount: Math.round(kwh * rate * 100) / 100, // same formula as services/monthlyBills.js
    currency: "₱",
    is_test: real ? 0 : 1, // the real October bill is not flagged as test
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
      const periods = rows.filter((x) => x.is_test).map((x) => x.period);
      const [r] = await db.query("DELETE FROM monthly_bills WHERE user_id = ? AND is_test = 1 AND period IN (?)", [user.id, periods]);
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