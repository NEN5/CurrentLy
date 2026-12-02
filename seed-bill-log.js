// STATIC monthly bill log for CurrentLy (finished bills, not live readings).
// Creates table `monthly_bills` if it does not exist, then writes Jan-Oct 2026 for one account.
// Independent from seed-demo-data.js (does not touch sensor_readings / daily_usage / devices).
//
//   node seed-bill-log.js --email user1@gmail.com           write (re-running updates the same rows)
//   node seed-bill-log.js --email user1@gmail.com --clear   remove this account's demo bill rows
//   node seed-bill-log.js --dry                             print the rows only, no database needed
//
// October 2026 is the REAL Meralco bill (26 Sep - 25 Oct 2026): meter 6,322 -> 6,492 = 170 kWh,
// rate PHP 15.08/kWh, Total Amount Due PHP 2,563.97.
// total_due is the raw bill total only. No generation / transmission / taxes / etc. breakdown is stored.
// Jan-Sep: kWh and meter readings come from the consumption chart printed on that bill (the chart's
// 2026 bars); the rate and total for those months are INVENTED, and every row is flagged is_demo = 1.

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);

const DRY = has("--dry");
const CLEAR = has("--clear");
const EMAIL = val("--email", "user1@gmail.com");

const CREATE_SQL = `CREATE TABLE IF NOT EXISTS monthly_bills (
  id int NOT NULL AUTO_INCREMENT,
  user_id int NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  bill_date date NOT NULL,
  prev_reading int DEFAULT NULL,
  curr_reading int DEFAULT NULL,
  kwh decimal(10,2) NOT NULL,
  rate_per_kwh decimal(8,2) NOT NULL,
  total_due decimal(10,2) NOT NULL,
  is_demo tinyint NOT NULL DEFAULT 0,
  created_at timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_bill_user_period (user_id, period_end),
  CONSTRAINT fk_bill_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
)`;

// Bill months in order. kwh = chart 2026 bars; rate = all-in PHP/kWh (only Oct is the real printed figure).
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
  { m: 10, kwh: 170, rate: 15.08, total: 2563.97 }, // real bill: Total Amount Due as printed
];
const OCT_END_READING = 6492; // current reading on the real bill; earlier readings are chained back from it
const YEAR = 2026;

const pad = (n) => String(n).padStart(2, "0");
const d = (y, m, day) => `${y}-${pad(m)}-${pad(day)}`;

function buildRows() {
  // reading at the end of each month's period, chained backwards from the real October reading
  const endReading = {};
  let r = OCT_END_READING;
  for (let i = MONTHS.length - 1; i >= 0; i--) {
    endReading[MONTHS[i].m] = r;
    r -= MONTHS[i].kwh;
  }
  const startOfJan = r; // reading on 25 Dec 2025

  return MONTHS.map(({ m, kwh, rate, total }) => {
    const prevM = m === 1 ? 12 : m - 1;
    const prevY = m === 1 ? YEAR - 1 : YEAR;
    return {
      period_start: d(prevY, prevM, 26),
      period_end: d(YEAR, m, 25),
      bill_date: d(YEAR, m, 25),
      prev_reading: m === 1 ? startOfJan : endReading[m - 1],
      curr_reading: endReading[m],
      kwh,
      rate_per_kwh: rate,
      total_due: total !== undefined ? total : Math.round(kwh * rate * 100) / 100,
      is_demo: total !== undefined ? 0 : 1, // the real October bill is not flagged as fake
    };
  });
}

function show(rows) {
  console.log("period                      reading        kWh   rate   total due");
  for (const x of rows)
    console.log(
      `${x.period_start} to ${x.period_end}  ${x.prev_reading}->${x.curr_reading}  ${String(x.kwh).padStart(4)}  ${x.rate_per_kwh.toFixed(2)}  ${x.total_due.toFixed(2).padStart(9)}${x.is_demo ? "" : "   <- real bill"}`,
    );
}

async function main() {
  const rows = buildRows();
  show(rows);
  if (DRY) return console.log("\n(dry run: nothing written)");

  const db = require("./data/db");
  try {
    const [[user]] = await db.execute("SELECT id FROM users WHERE email = ?", [EMAIL]);
    if (!user) throw new Error(`No account with email ${EMAIL} (sign up first, then re-run)`);

    await db.execute(CREATE_SQL);
    if (CLEAR) {
      // removes this account's bill rows entirely (including the real October row, so a re-run restores it)
      await db.execute("DELETE FROM monthly_bills WHERE user_id = ?", [user.id]);
      return console.log(`\nBill log cleared for ${EMAIL}.`);
    }

    for (const x of rows) {
      await db.execute(
        `INSERT INTO monthly_bills
           (user_id, period_start, period_end, bill_date, prev_reading, curr_reading, kwh, rate_per_kwh, total_due, is_demo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           period_start = VALUES(period_start), bill_date = VALUES(bill_date),
           prev_reading = VALUES(prev_reading), curr_reading = VALUES(curr_reading),
           kwh = VALUES(kwh), rate_per_kwh = VALUES(rate_per_kwh),
           total_due = VALUES(total_due), is_demo = VALUES(is_demo)`,
        [user.id, x.period_start, x.period_end, x.bill_date, x.prev_reading, x.curr_reading, x.kwh, x.rate_per_kwh, x.total_due, x.is_demo],
      );
    }
    console.log(`\nWrote ${rows.length} monthly bills for ${EMAIL}.`);
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error("seed failed:", err.message);
  process.exit(1);
});
