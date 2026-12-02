// Compare what the PZEM meter recorded with a real Meralco bill for the SAME dates.
// Sums daily_usage (kWh per PH day) for the account between --from and --to (inclusive) and prints it next to
// the bill's kWh. The fake "demo" device from seed-demo-data.js is excluded.
//
//   node compare-bill.js --email user1@gmail.com --from 2026-10-26 --to 2026-11-25 --kwh 152
//
// Note: today's day is not in daily_usage until it has finished, so use a period that has ended.

const args = process.argv.slice(2);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);
const EMAIL = val("--email", "user1@gmail.com");
const FROM = val("--from", "2026-10-26");
const TO = val("--to", "2026-11-25");
const BILL_KWH = Number(val("--kwh", 152));
const DEMO_MAC = "DE:MO:SE:ED:00:01";

async function main() {
  const db = require("./data/db");
  try {
    const [[user]] = await db.execute("SELECT id FROM users WHERE email = ?", [EMAIL]);
    if (!user) throw new Error(`No account with email ${EMAIL}`);

    const [rows] = await db.execute(
      `SELECT DATE_FORMAT(du.day, '%Y-%m-%d') AS day, SUM(du.kwh) AS kwh
       FROM daily_usage du JOIN devices d ON d.id = du.device_id
       WHERE d.user_id = ? AND d.mac <> ? AND du.day BETWEEN ? AND ?
       GROUP BY du.day ORDER BY du.day`,
      [user.id, DEMO_MAC, FROM, TO],
    );

    const days = Math.round((Date.parse(TO) - Date.parse(FROM)) / 86400000) + 1;
    const measured = rows.reduce((s, r) => s + Number(r.kwh), 0);
    const withUsage = rows.filter((r) => Number(r.kwh) > 0).length;

    console.log(`Account ${EMAIL} (user_id ${user.id}), ${FROM} to ${TO} (${days} days)\n`);
    for (const r of rows) console.log(`${r.day}  ${Number(r.kwh).toFixed(3)} kWh`);
    console.log(`\nDays with readings: ${withUsage} of ${days}${withUsage < days ? "  <- missing days make the total look low" : ""}`);
    console.log(`PZEM total:  ${measured.toFixed(2)} kWh   (${(withUsage ? measured / withUsage : 0).toFixed(2)} kWh per day with readings)`);
    console.log(`Meralco bill: ${BILL_KWH.toFixed(2)} kWh  (${(BILL_KWH / days).toFixed(2)} kWh per day)`);
    console.log(`PZEM is ${((measured / BILL_KWH) * 100).toFixed(1)}% of the bill (difference ${(measured - BILL_KWH).toFixed(2)} kWh)`);
  } finally {
    await db.end();
  }
}

main().catch((err) => {
  console.error("compare failed:", err.message);
  process.exit(1);
});
