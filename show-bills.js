const db = require("./data/db");
(async () => {
  const [t] = await db.query("SHOW CREATE TABLE monthly_bills");
  console.log(t[0]["Create Table"]);
  const [r] = await db.query("SELECT * FROM monthly_bills LIMIT 5");
  console.log(r);
  const [all] = await db.query("SHOW TABLES");
  console.log(all.map((x) => Object.values(x)[0]).join(", "));
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });