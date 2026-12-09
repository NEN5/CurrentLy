// SIMULATED LIVE METER for CurrentLy (testing only). Run it after seed-demo-data.js.
// Every 20 s it POSTs a reading to the real /api/sensor-data endpoint, exactly like the ESP32 does, so the
// dashboard shows Online and the watts keep moving (fridge cycling, 3 fans, TV, router).
// Leave it running; stop it with Ctrl+C and the dashboard goes Offline about a minute later.
//
//   node simulate-live.js                                  uses SERVER_URL from .env, else the Render address below
//   node simulate-live.js --url https://your-app.onrender.com --interval 20 --seed 7
//   node simulate-live.js --devices DE:MO:SE:ED:00:01=7,DE:MO:SE:ED:00:02=11   several demo meters at once
//        (each is MAC=seed, the same MAC and --seed that were given to seed-demo-data.js; also read from
//         the DEMO_DEVICES environment variable). Without it: the first demo meter with seed 7.
//
// On start it also fills any gap between the last stored reading and now (so closing the script for a
// while does not leave a fake "power outage" in History). If the gap is over 3 days, run seed-demo-data.js again.
// Synthetic data. Do not present it as measured data in the thesis.
// Turn the real ESP32 off while this runs: two meters would take turns being "the" device.

require("dotenv").config();
const M = require("./demo-model");
const { MIN, PH, sqlUtc } = M;

const args = process.argv.slice(2);
const val = (f, d) => (args.includes(f) ? args[args.indexOf(f) + 1] : d);
const URL_BASE = (val("--url", process.env.SERVER_URL || "https://currently-live.onrender.com")).replace(/\/+$/, "");
const INTERVAL_S = Math.max(5, Number(val("--interval", 20)));
const SEED = Number(val("--seed", 7)); // must match the seed script
const DEMO_MAC = "DE:MO:SE:ED:00:01";
const DEVICES = (val("--devices", process.env.DEMO_DEVICES || "") || "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => {
    const [mac, seed] = x.split("=");
    return { mac: mac.toUpperCase(), seed: Number(seed) || SEED };
  });
if (!DEVICES.length) DEVICES.push({ mac: DEMO_MAC, seed: SEED });

const g = M.gaussOf(M.rng(Date.now() % 100000));
const stamp = () => new Date(Date.now() + PH).toISOString().slice(11, 19);

async function prepare(DEMO_MAC, SEED) {
  const db = require("./data/db");
  try {
    const [[dev]] = await db.execute("SELECT id, api_key FROM devices WHERE mac = ?", [DEMO_MAC]);
    if (!dev) throw new Error("No demo device yet. Run: node seed-demo-data.js --email you@example.com");
    const [[last]] = await db.execute(
      "SELECT total_kwh AS e, UNIX_TIMESTAMP(recorded_at) * 1000 AS t FROM sensor_readings WHERE device_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1",
      [dev.id],
    );
    let energy = last ? Number(last.e) : 12.3456;
    const lastMs = last ? Number(last.t) : Date.now() - 5 * MIN;
    const nowMs = Math.floor(Date.now() / MIN) * MIN;
    if (nowMs - lastMs > 72 * 3600000) throw new Error("The last stored reading is over 3 days old. Run seed-demo-data.js again first.");
    if (nowMs - lastMs > 2 * MIN) {
      const fill = M.generate({ fromMs: lastMs + MIN, toMs: nowMs, energy0: energy, seed: SEED });
      for (let i = 0; i < fill.rows.length; i += 1000) {
        const chunk = fill.rows.slice(i, i + 1000).map((r) => [dev.id, +r.v.toFixed(1), +r.a.toFixed(3), +r.w.toFixed(1), +r.e.toFixed(4), sqlUtc(r.t)]);
        await db.query(
          "INSERT INTO sensor_readings (device_id, voltage, current_amps, active_power_watts, total_kwh, recorded_at) VALUES ?",
          [chunk],
        );
      }
      energy = fill.energy;
      console.log(`[${stamp()}] Filled ${fill.rows.length} missing minutes up to now.`);
    }
    return { key: dev.api_key, energy };
  } finally {
    await db.end();
  }
}

async function runDevice(mac, SEED) {
  const { key, energy: e0 } = await prepare(mac, SEED);
  let energy = e0;
  let lastTick = Date.now();
  console.log(`[${stamp()}] Live simulation started for ${mac} -> ${URL_BASE} every ${INTERVAL_S}s (Ctrl+C to stop)`);

  const tick = async () => {
    const now = Date.now();
    const x = M.instant(now, SEED, g, 0.03);
    energy += (x.w * (now - lastTick)) / 3.6e9; // watt-milliseconds -> kWh
    lastTick = now;
    const body = {
      voltage: +x.v.toFixed(1),
      current: +x.a.toFixed(3),
      power: +x.w.toFixed(1),
      energy: +energy.toFixed(4),
    };
    try {
      const res = await fetch(URL_BASE + "/api/sensor-data", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(70000), // the free Render server can take a minute to wake up
      });
      console.log(`[${stamp()}] ${mac.slice(-5)} ${body.power} W  ${body.voltage} V  ${body.current} A  ${body.energy} kWh -> HTTP ${res.status}`);
      if (res.status === 401) console.log("The key was rejected. Re-run seed-demo-data.js, then start this again.");
    } catch (err) {
      console.log(`[${stamp()}] send failed (${err.message}) - will try again`);
    }
  };

  await tick();
  setInterval(tick, INTERVAL_S * 1000);
}

// Every demo meter runs on its own. One that cannot start (not seeded yet) does not stop the others; the
// process then ends after a minute so a supervisor (server.js with DEMO_LIVE=on) starts it again and retries.
async function main() {
  let failed = 0;
  for (const d of DEVICES) {
    try {
      await runDevice(d.mac, d.seed);
    } catch (err) {
      failed++;
      console.error(`simulate-live failed for ${d.mac}: ${err.message}`);
    }
  }
  if (failed === DEVICES.length) process.exit(1);
  if (failed) setTimeout(() => process.exit(1), 60000);
}

main().catch((err) => {
  console.error("simulate-live failed:", err.message);
  process.exit(1);
});
