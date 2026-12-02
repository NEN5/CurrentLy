// SIMULATED household load model shared by seed-demo-data.js and simulate-live.js.
// Appliances: 1 refrigerator, 3 electric fans, 1 TV, 1 router. Synthetic data for testing only.
// Each PH calendar day has its own repeatable pattern (same seed + same date = same day), so the
// seeded history and the live feed continue each other without a visible seam.

const MIN = 60000,
  DAY = 86400000,
  PH = 8 * 3600000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const sqlUtc = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const phDayStart = (ms) => Math.floor((ms + PH) / DAY) * DAY - PH; // UTC ms of PH midnight
const dayIndex = (ms) => Math.floor((ms + PH) / DAY);
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gaussOf = (r) => () => (r() + r() + r() + r() - 2) * 1.7;

// 0.4 (cool) .. 1.3 (very hot): hotter days = fans on faster/longer, fridge works harder
function weatherFor(di, seed) {
  const r = rng(seed * 7919 + di);
  return clamp(0.85 + 0.25 * Math.sin(di / 3.7) + 0.12 * gaussOf(r)(), 0.4, 1.3);
}

const profiles = new Map();
// Watts for each minute of one PH day (index 0 = 00:00 PH).
function dayProfile(di, seed) {
  const key = seed + ":" + di;
  if (profiles.has(key)) return profiles.get(key);
  const r = rng(seed * 100003 + di);
  const g = gaussOf(r);
  const dow = (di + 4) % 7; // 1970-01-01 was a Thursday; 0 = Sunday
  const weekend = dow === 0 || dow === 6;
  const weather = weatherFor(di, seed);
  const w = new Float64Array(1440);
  const add = (from, to, watts) => {
    for (let m = Math.round(from); m < Math.round(to); m++) w[((m % 1440) + 1440) % 1440] += watts; // wraps past midnight
  };

  add(0, 1440, 10 + 0.4 * g()); // router: always on

  // Refrigerator: compressor cycles (old, non-inverter unit); longer "on" part of the cycle when hot
  const comp = 178 + 12 * g(),
    onMin = Math.round(21 + 9 * (weather - 0.4)),
    off = Math.floor(r() * 40);
  for (let m = 0; m < 1440; m++) {
    const c = (m + off) % 40;
    w[m] += c < onMin ? comp * (c < 1 ? 1.3 : 1) : 4; // 1.3x = start-up surge, 4 W = light/controller
  }

  // Three electric fans (stand fans): speed follows the weather
  const speed = 41 + 32 * weather;
  const fan = () => speed * (0.93 + 0.14 * r());
  add(1200 + 30 * r(), 1440 + 390 + 20 * r(), fan()); // bedroom 1: evening to morning
  add(1230 + 30 * r(), 1440 + 360 + 20 * r(), fan()); // bedroom 2
  const cFrom = (weekend ? 540 : 600) + 30 * r(),
    cTo = 1320 + 30 * r() + (weather > 1 ? 45 : 0);
  const cW = fan();
  add(cFrom, cTo, cW); // living room, daytime
  const gap = cFrom + 120 + 200 * r(); // someone steps out for a while
  add(gap, gap + 40 + 50 * r(), -cW);

  // TV (LED, ~105 W)
  const tvW = 105 + 12 * g();
  if (weekend) {
    add(720 + 60 * r(), 1380 + 20 * r(), tvW);
    const t = 900 + 60 * r();
    add(t, t + 70 + 40 * r(), -tvW); // afternoon break
  } else {
    add(1080 + 30 * r(), 1350 + 40 * r(), tvW);
    if (r() > 0.6) add(1210 + 20 * r(), 1230 + 25 * r(), -tvW); // short break
  }
  add(1080, 1200, 9 * (r() > 0.5 ? 1 : 0)); // phone charging

  profiles.set(key, w);
  if (profiles.size > 40) profiles.delete(profiles.keys().next().value);
  return w;
}

function powerFactor(watts) {
  return clamp(0.55 + 0.35 * Math.min(1, watts / 260), 0.5, 0.95);
}
function voltsFor(minuteOfDay, watts, g) {
  return 229.5 + 1.8 * Math.sin((minuteOfDay / 1440) * 2 * Math.PI - 1) - (watts / 1000) * 1.4 + 0.7 * g();
}

// One reading for an instant (used by the live feed). jitter: fraction of noise (0.02 = 2 %).
function instant(ms, seed, g, jitter = 0.02) {
  const di = dayIndex(ms);
  const m = Math.floor(((ms + PH) % DAY) / MIN);
  const watts = Math.max(8, dayProfile(di, seed)[m] * (1 + jitter * g()));
  const volts = voltsFor(m, watts, g);
  const amps = watts / (volts * powerFactor(watts));
  return { v: volts, a: amps, w: watts };
}

// Minute-by-minute readings from fromMs to toMs (inclusive). gaps = [[start,end]] have no readings
// (power out); brown = [[start,end]] have low voltage. Returns rows, kWh per PH day, and the final kWh counter.
function generate({ fromMs, toMs, energy0, seed, gaps = [], brown = [] }) {
  const r = rng(seed * 31 + 5),
    g = gaussOf(r);
  const rows = [],
    days = new Map();
  let e = energy0;
  for (let t = Math.ceil(fromMs / MIN) * MIN; t <= toMs; t += MIN) {
    if (gaps.some(([s, f]) => t >= s && t < f)) continue;
    const inBrown = brown.some(([s, f]) => t >= s && t < f);
    const x = instant(t, seed, g, 0.025);
    let { v, a, w } = x;
    if (inBrown) {
      w *= 0.82;
      v = 186 + 6 * r() - 3;
      a = w / (v * powerFactor(w));
    }
    e += w / 60000;
    const day = ymd(t + PH);
    days.set(day, (days.get(day) || 0) + w / 60000);
    rows.push({ t, v, a, w, e });
  }
  return { rows, days, energy: e };
}

module.exports = { MIN, DAY, PH, ymd, sqlUtc, phDayStart, dayIndex, rng, gaussOf, dayProfile, instant, generate };
