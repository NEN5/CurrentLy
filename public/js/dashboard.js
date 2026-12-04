if (!localStorage.getItem("token")) location.href = "/login.html";

const $ = (id) => document.getElementById(id);
let state = { range: "daily", summary: null };
const money = (n, c) =>
  c +
  n.toLocaleString("en-PH", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const kwh = (n) =>
  n.toLocaleString("en-PH", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
// Small amounts (an hour's use) keep 3 decimals so they do not show as 0.0.
const kwhFine = (n) =>
  n.toLocaleString("en-PH", {
    minimumFractionDigits: n < 1 ? 3 : 1,
    maximumFractionDigits: n < 1 ? 3 : 1,
  });

// ---- Summary: bill, kWh, trend ---------------------------------------------
async function loadSummary() {
  const s = (state.summary = await API.get("/sensor-data/summary"));
  $("bill").textContent = money(s.bill, s.currency);
  $("projected").textContent = s.billCycle
    ? `Projected by ${shortDate(s.billCycle.end)}: ${money(s.projectedBill, s.currency)}`
    : `Projected for the month: ${money(s.projectedBill, s.currency)}`;
  renderCycle(s);
  $("monthKwh").textContent = kwh(s.monthKwh);
  $("todayKwh").textContent = kwh(s.todayKwh);
  // Offline: keep showing the last reading the meter sent instead of dropping to zero.
  $("livePower").textContent =
    s.livePower === null ? "—" : Math.round(s.livePower);
  $("liveLabel").textContent = s.livePower !== null && !s.liveOnline ? "Last reading (meter offline)" : "Current watts";
  if (document.activeElement !== $("rate")) $("rate").value = s.rate.toFixed(2);
  $("rateUnit").textContent = s.currency;
  $("yourRate").textContent = s.rate.toFixed(2);
  $("yourRateLabel").textContent =
    s.rateSource === "custom"
      ? "Your rate (custom)"
      : s.rateSource === "bill"
        ? "Your rate this month"
        : "Your est. rate (Meralco)";
  $("calcRate").textContent = `${s.currency}${s.rate.toFixed(2)} per kWh`;
  showRateState(s);
  renderChart();
}
function renderChart() {
  const s = state.summary;
  if (!s) return;
  $("chartHint").textContent = {
    hourly: "Last 24 hours",
    daily: s.billCycle ? `This billing cycle: ${shortDate(s.billCycle.start)} to ${shortDate(s.billCycle.end)}` : "This billing cycle",
    monthly: "Last 6 billing cycles",
  }[state.range];
  drawTrend($("chart"), s[state.range] || [], (p) => {
    $("readout").textContent = p
      ? `${p.label}: ${kwhFine(p.value)} kWh (${money(p.value * s.rate, s.currency)})`
      : "Hover or tap the chart for details";
  });
}
// Redraw when the chart's width changes (phone rotated, window resized, sidebar opened) so it always fits.
let chartW = 0;
new ResizeObserver(() => {
  const w = $("chart").clientWidth;
  if (w && w !== chartW) {
    chartW = w;
    renderChart();
  }
}).observe($("chart"));
document.querySelectorAll("[data-range]").forEach((b) =>
  b.addEventListener("click", () => {
    state.range = b.dataset.range;
    document
      .querySelectorAll("[data-range]")
      .forEach((x) => x.setAttribute("aria-pressed", x === b));
    renderChart();
  }),
);

// ---- ESP32 INTEGRATION: device status pill ---------------------------------
// Polls GET /api/device/status. The server marks the device online while the ESP32
// keeps POSTing to /api/sensor-data (timeout is ONLINE_TIMEOUT_MS in data/store.js).
async function loadStatus() {
  const d = await API.get("/device/status");
  const labels = { online: "Online", offline: "Offline" };
  $("status").dataset.state = d.state;
  $("statusText").textContent = labels[d.state];
  $("status").title = d.reason === "mains_off"
    ? "Main power is off (the meter is not reading any supply)"
    : d.lastSeen
    ? `Last seen ${Math.round((d.serverTime - d.lastSeen) / 1000)} seconds ago`
    : "No data received yet";
}

// ---- Settings (sidebar > Settings) ------------------------------------------------
// The rate defaults to Meralco's current rate, shown with 2 decimals. Changing it asks first, because a
// custom rate can make the bill estimate inaccurate; "Use Meralco rate" goes back to the default.
const sdlg = $("settings"),
  cdlg = $("rateConfirm");
const isGuest = () => localStorage.getItem("token") === "guest";
function lockRate(locked) {
  $("rate").readOnly = locked;
  $("rateEdit").hidden = !locked;
}
function showRateState(s) {
  // runs with every summary refresh
  const custom = !!s.rateCustom,
    meralco = `${s.currency}${s.defaultRate.toFixed(2)}`;
  $("rateInfo").textContent = custom
    ? `Custom rate in use. Meralco's current rate is ${meralco}.`
    : s.rateSource === "bill"
      ? `Using your rate from your last bill (${s.currency}${s.rate.toFixed(2)}). Meralco's current rate is ${meralco}.`
      : "Using Meralco's current rate (default).";
  $("rateWarn").hidden = !custom;
  $("rateReset").hidden = !custom;
  $("rateConfirmDefault").textContent = meralco;
  if (custom) lockRate(false);
  else if (document.activeElement !== $("rate")) lockRate(true);
}
$("settingsOpen").addEventListener("click", () => {
  $("rateMsg").textContent = "";
  sdlg.showModal();
});
$("settingsClose").addEventListener("click", () => sdlg.close());
sdlg.addEventListener("click", (e) => {
  if (e.target === sdlg) sdlg.close();
});
$("rateEdit").addEventListener("click", () => {
  if (isGuest()) {
    $("rateMsg").textContent = "Log in to change the rate.";
    return;
  }
  cdlg.showModal();
});
$("rateConfirmCancel").addEventListener("click", () => cdlg.close());
$("rateConfirmYes").addEventListener("click", () => {
  cdlg.close();
  lockRate(false);
  $("rateWarn").hidden = false;
  $("rate").focus();
  $("rate").select();
});
cdlg.addEventListener("click", (e) => {
  if (e.target === cdlg) cdlg.close();
});
$("rate").addEventListener("change", async (e) => {
  const v = Math.round(Number(e.target.value) * 100) / 100; // 2 decimals, like Meralco
  if (!(v > 0)) {
    $("rateMsg").textContent = "Enter a rate above 0.00.";
    loadSummary();
    return;
  }
  try {
    await API.put("/tariff", { rate: v });
    $("rateMsg").textContent = "";
    e.target.value = v.toFixed(2);
  } catch (err) {
    $("rateMsg").textContent = err.message;
  }
  loadSummary();
});
$("rateReset").addEventListener("click", async () => {
  try {
    await API.put("/tariff", { reset: true });
    $("rateMsg").textContent = "";
  } catch (err) {
    $("rateMsg").textContent = err.message;
  }
  lockRate(true);
  loadSummary();
});
// Logout asks for confirmation first, to avoid accidental clicks.
const ldlg = $("logoutConfirm");
$("logout").addEventListener("click", () => ldlg.showModal());
$("logoutCancel").addEventListener("click", () => ldlg.close());
$("logoutYes").addEventListener("click", () => {
  localStorage.clear();
  location.href = "/login.html";
});
ldlg.addEventListener("click", (e) => {
  if (e.target === ldlg) ldlg.close();
});

// ---- Floating calculator (client-side only, no backend) ----------------------
const dlg = $("calc");
$("calcOpen").addEventListener("click", () => {
  dlg.showModal();
  calc();
});
$("calcClose").addEventListener("click", () => dlg.close());
dlg.addEventListener("click", (e) => {
  if (e.target === dlg) dlg.close();
}); // click outside closes; Esc works natively
["watts", "hours"].forEach((id) => $(id).addEventListener("input", calc));
function calc() {
  const s = state.summary || { rate: 12, currency: "₱" };
  const w = Math.max(0, Number($("watts").value) || 0),
    h = Math.min(24, Math.max(0, Number($("hours").value) || 0));
  const day = (w * h) / 1000; // kWh per day
  $("rDayKwh").textContent = kwh(day);
  $("rMonthKwh").textContent = kwh(day * 30);
  $("rDay").textContent = money(day * s.rate, s.currency);
  $("rMonth").textContent = money(day * 30 * s.rate, s.currency);
}

// ---- Device pairing: 6-digit code with a countdown (the API key is never shown) ----
const pdlg = $("pair");
let pairTimer = null,
  pairEnd = 0;
function pairTick() {
  const left = Math.round((pairEnd - Date.now()) / 1000);
  if (left <= 0) {
    clearInterval(pairTimer);
    $("pairCode").textContent = "——";
    $("pairTimer").textContent = 'Code expired. Tap "New code".';
    return;
  }
  $("pairTimer").textContent =
    `Expires in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}
async function newPairCode() {
  $("pairMsg").textContent = "";
  try {
    const r = await API.post("/device/pair-code");
    $("pairCode").textContent = r.code;
    pairEnd = Date.now() + r.expiresInSec * 1000;
    clearInterval(pairTimer);
    pairTimer = setInterval(pairTick, 1000);
    pairTick();
  } catch (err) {
    $("pairMsg").textContent = err.message;
  }
}
$("pairOpen").addEventListener("click", () => {
  pdlg.showModal();
  newPairCode();
});
$("pairNew").addEventListener("click", newPairCode);
$("pairClose").addEventListener("click", () => pdlg.close());
pdlg.addEventListener("close", () => clearInterval(pairTimer));
pdlg.addEventListener("click", (e) => {
  if (e.target === pdlg) pdlg.close();
});

loadSummary();
loadStatus();
setInterval(loadSummary, 5000);
setInterval(loadStatus, 10000);

// ---- Meralco monthly rate (from /api/rates/meralco; defaults to September 2026) ----
async function loadMeralcoRate() {
  const el = $("rateKwh");
  if (!el) return;
  try {
    const r = await API.get("/rates/meralco");
    el.textContent = r.overall_rate_per_kwh.toFixed(2);
    el.title = `Meralco ${r.billing_period} (${r.rate_change.direction} of ₱${r.rate_change.amount_per_kwh.toFixed(2)}/kWh)`;
    const pill = $("meralcoPill");
    if (pill) pill.title = `Meralco's current rate, ${el.title.replace(/^Meralco /, "")}`;
  } catch {
    /* keep the value already in the HTML */
  }
}
loadMeralcoRate();
setInterval(loadMeralcoRate, 6 * 3600 * 1000);

// ---- Nerd mode: raw PZEM readings + values derived from them -----------------------------
// Uses GET /sensor-data/latest (voltage, current, power, energy). S, Q and power factor are
// calculated here: S = V x A, Q = sqrt(S^2 - P^2), PF = P / S.
let nerdOn = localStorage.getItem("nerd") === "1";
const NERD_IDS = ["nV", "nA", "nW", "nVA", "nVAR", "nPF", "nKWH"];
function nerdBlank() {
  NERD_IDS.forEach((id) => {
    $(id).textContent = "—";
  });
}
async function loadNerd() {
  if (!nerdOn) return;
  if (localStorage.getItem("token") === "guest") {
    nerdBlank();
    return;
  } // /latest needs a login
  try {
    const stale = !state.summary || state.summary.livePower === null; // the meter has never sent a reading
    if (stale) {
      nerdBlank();
      return;
    }
    const { latest: r } = await API.get("/sensor-data/latest");
    if (!r) {
      nerdBlank();
      return;
    }
    const S = r.voltage * r.current; // apparent power, VA
    const Q = Math.sqrt(Math.max(S * S - r.power * r.power, 0)); // reactive power, var
    const pf = S > 0 ? Math.min(r.power / S, 1) : 0;
    $("nV").textContent = r.voltage.toFixed(1);
    $("nA").textContent = r.current.toFixed(3);
    $("nW").textContent = r.power.toFixed(1);
    $("nVA").textContent = S.toFixed(1);
    $("nVAR").textContent = Q.toFixed(1);
    $("nPF").textContent = pf.toFixed(2);
    $("nKWH").textContent = r.energy.toFixed(3);
  } catch {
    /* keep the last values on a transient error */
  }
}
function applyNerd() {
  $("nerdToggle").checked = nerdOn;
  $("nerdGrid").hidden = !nerdOn;
  $("livePower").hidden = nerdOn;
  $("liveLabel").hidden = nerdOn;
  document.querySelector(".metrics").classList.toggle("nerd", nerdOn);
  if (nerdOn) loadNerd();
}
$("nerdToggle").addEventListener("change", (e) => {
  nerdOn = e.target.checked;
  localStorage.setItem("nerd", nerdOn ? "1" : "0");
  applyNerd();
});
applyNerd();
setInterval(loadNerd, 5000);
// ---- Phone numbers: add a number, confirm it with a code the meter texts to it ----------------
const phdlg = $("phones");
let verifyingId = null;
function phoneMsg(text, good) {
  const el = $("phoneMsg");
  el.textContent = text || "";
  el.classList.toggle("ok", !!good);
}
function textBtn(label, fn) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "link";
  b.textContent = label;
  b.addEventListener("click", fn);
  return b;
}
function showVerify(n) {
  verifyingId = n.id;
  $("phoneVerifyLabel").textContent =
    `Enter the 6-digit code sent to ${n.phone}`;
  $("phoneCode").value = "";
  $("phoneVerify").hidden = false;
  $("phoneCode").focus();
}
function hideVerify() {
  verifyingId = null;
  $("phoneVerify").hidden = true;
}
function renderPhones(numbers, max) {
  const list = $("phoneList");
  list.replaceChildren();
  if (!numbers.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No numbers yet.";
    list.append(li);
  }
  for (const n of numbers) {
    const li = document.createElement("li");
    li.className = "phone-item";
    const num = document.createElement("span");
    num.className = "phone-num";
    num.textContent = n.phone;
    const badge = document.createElement("span");
    badge.className = "phone-badge " + n.status;
    badge.textContent = n.status === "verified" ? "Verified" : "Pending";
    li.append(num, badge);
    if (n.status === "pending")
      li.append(textBtn("Enter code", () => showVerify(n)));
    li.append(textBtn("Remove", () => removePhone(n.id)));
    list.append(li);
  }
  $("phoneAdd").hidden = numbers.length >= max; // at the limit: remove one to add another
  if (
    verifyingId &&
    !numbers.some((n) => n.id === verifyingId && n.status === "pending")
  )
    hideVerify();
}
async function loadPhones() {
  try {
    const r = await API.get("/phones");
    renderPhones(r.numbers, r.max);
  } catch (err) {
    phoneMsg(err.message);
  }
}
async function removePhone(id) {
  phoneMsg("");
  try {
    await API.del("/phones/" + id);
  } catch (err) {
    phoneMsg(err.message);
  }
  loadPhones();
}
$("phoneAdd").addEventListener("submit", async (e) => {
  e.preventDefault();
  phoneMsg("");
  $("phoneSend").disabled = true;
  try {
    const r = await API.post("/phones", { phone: $("phoneInput").value });
    $("phoneInput").value = "";
    showVerify(r);
    phoneMsg(
      r.deviceOnline
        ? "Code is on its way. Your meter is sending the text."
        : "Waiting for your meter to come online to send the text. The code stays valid for 5 minutes.",
      true,
    );
    await loadPhones();
  } catch (err) {
    phoneMsg(err.message);
  } finally {
    $("phoneSend").disabled = false;
  }
});
$("phoneVerify").addEventListener("submit", async (e) => {
  e.preventDefault();
  phoneMsg("");
  try {
    await API.post(`/phones/${verifyingId}/verify`, {
      code: $("phoneCode").value.trim(),
    });
    hideVerify();
    phoneMsg("Number verified. Your meter will text it on theft alerts.", true);
    loadPhones();
  } catch (err) {
    phoneMsg(err.message);
  }
});
$("phoneResend").addEventListener("click", async () => {
  phoneMsg("");
  try {
    await API.post(`/phones/${verifyingId}/resend`);
    phoneMsg("New code requested.", true);
  } catch (err) {
    phoneMsg(err.message);
  }
});
$("phonesOpen").addEventListener("click", () => {
  phoneMsg("");
  phdlg.showModal();
  loadPhones();
});
$("phonesClose").addEventListener("click", () => phdlg.close());
phdlg.addEventListener("close", hideVerify);
phdlg.addEventListener("click", (e) => {
  if (e.target === phdlg) phdlg.close();
});

// ---- SIM messages: the bell shows how many texts the meter's SIM received since you last looked ----
const idlg = $("inbox");
function setBadge(n) {
  $("bellBadge").textContent = n > 99 ? "99+" : String(n);
  $("bellBadge").hidden = n < 1;
  $("bell").setAttribute("aria-label", n ? `Messages, ${n} new` : "Messages");
}
async function loadInboxCount() {
  if (localStorage.getItem("token") === "guest") return; // the inbox needs a login
  try {
    setBadge((await API.get("/inbox")).unread);
  } catch {
    /* keep the last count */
  }
}
function renderInbox(messages) {
  const list = $("inboxList");
  list.replaceChildren();
  if (!messages.length) {
    const li = document.createElement("li");
    li.className = "muted";
    li.textContent = "No messages yet.";
    list.append(li);
  }
  for (const m of messages) {
    const li = document.createElement("li");
    li.className = "inbox-item" + (m.read ? "" : " new");
    const top = document.createElement("div");
    top.className = "inbox-top";
    const from = document.createElement("span");
    from.className = "inbox-from";
    from.textContent = m.from;
    const time = document.createElement("span");
    time.className = "inbox-time";
    time.textContent = new Date(m.at).toLocaleString("en-PH", {
      dateStyle: "medium",
      timeStyle: "short",
    });
    const body = document.createElement("p");
    body.className = "inbox-body";
    body.textContent = m.text;
    top.append(from, time);
    li.append(top, body);
    list.append(li);
  }
}
async function openInbox() {
  $("inboxMsg").textContent = "";
  idlg.showModal();
  try {
    const r = await API.get("/inbox");
    renderInbox(r.messages); // texts that were new when you opened it stay highlighted
    if (r.unread) await API.post("/inbox/read");
    setBadge(0);
  } catch (err) {
    $("inboxMsg").textContent = err.message;
  }
}
$("bell").addEventListener("click", openInbox);
$("inboxClose").addEventListener("click", () => idlg.close());
$("inboxClear").addEventListener("click", async () => {
  try {
    await API.del("/inbox");
    renderInbox([]);
    setBadge(0);
  } catch (err) {
    $("inboxMsg").textContent = err.message;
  }
});
idlg.addEventListener("click", (e) => {
  if (e.target === idlg) idlg.close();
});
loadInboxCount();
setInterval(loadInboxCount, 20000);

// ---- History (sidebar > History): the logs live on their own page, history.html ----------------
$("outageOpen").addEventListener("click", () => {
  location.href = "history.html#outages";
});
$("theftOpen").addEventListener("click", () => {
  location.href = "history.html#theft";
});
$("billsOpen").addEventListener("click", () => {
  location.href = "history.html#bills";
});

// ---- Meter reading (sidebar > Meter reading) ----------------------------------------------------
// The user types the reading from the last bill and the reading on the meter now. The server turns that into
// "kWh this month" (difference + PZEM kWh since) and returns it as summary.cycle (see services/meterCycle.js).
const mdlg = $("meterDlg");
const shortDate = (ymd) =>
  new Date(ymd + "T00:00:00").toLocaleDateString("en-PH", { month: "short", day: "numeric" });
const reading = (n) => n.toLocaleString("en-PH", { maximumFractionDigits: 2 });
const localInput = (ms) => {
  const d = new Date(ms - new Date(ms).getTimezoneOffset() * 60000);
  return d.toISOString().slice(0, 16); // yyyy-mm-ddThh:mm in the browser's own time
};

// Line under the bill: where the number comes from, and the result of the last re-sync check.
let cycleNote = "";
// Previous / current reading strip on the home page, so the user can redo the subtraction by hand.
// Current reading = the reading they typed + what the PZEM measured since. Shown to 2 decimals and the
// difference is taken from the rounded values, so what is on screen always subtracts exactly.
const r2 = (n) => n.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function renderReadings(c) {
  $("readingStrip").hidden = $("readingNote").hidden = !c;
  if (!c) return;
  const prev = Math.round(c.prevReading * 100) / 100,
    cur = Math.round(c.estReading * 100) / 100;
  $("rsPrev").textContent = r2(prev);
  $("rsCur").textContent = r2(cur);
  $("rsKwh").textContent = r2(Math.round((cur - prev) * 100) / 100);
}
function renderCycle(s) {
  const c = s.cycle,
    line = $("cycleLine");
  renderReadings(c);
  $("meterOpenHero").textContent = c ? "Update meter reading" : "Enter meter reading";
  if (!c) {
    // No typed readings yet: say which days "this month" covers (Meralco's cycle, 26th to 25th).
    line.hidden = !s.billCycle;
    if (s.billCycle)
      line.textContent = `Billing cycle ${shortDate(s.billCycle.start)} to ${shortDate(s.billCycle.end)}, like Meralco's reading cycle.`;
    return;
  }
  line.hidden = false;
  line.textContent =
    `From your meter reading of ${reading(c.curReading)} on ${new Date(c.curAtMs).toLocaleDateString("en-PH", { month: "short", day: "numeric" })}` +
    ` + ${kwhFine(c.sinceKwh)} kWh measured since. Next reading ${shortDate(c.nextDate)}.` +
    (cycleNote ? " " + cycleNote : "");
}

function meterPreview() {
  const p = Number($("mPrev").value),
    c = Number($("mCur").value);
  const ok = $("mPrev").value !== "" && $("mCur").value !== "" && c >= p;
  $("meterPreview").textContent = ok
    ? `kWh so far this cycle: ${kwh(c - p)} (current − previous)`
    : "";
}

function openMeter() {
  const c = state.summary && state.summary.cycle;
  $("meterMsg").textContent = "";
  $("mPrev").value = c ? c.prevReading : "";
  $("mPrevDate").value = c ? c.prevDate : "";
  $("mNextDate").value = c ? c.nextDate : "";
  $("mCur").value = "";
  $("mCurAt").value = localInput(Date.now());
  $("mAmt").value = c && c.billAmount !== null ? c.billAmount : "";
  $("mBillKwh").value = c && c.billKwh !== null ? c.billKwh : "";
  $("mBillBox").open = !!(c && c.yourRate);
  $("meterClear").hidden = !c;
  meterPreview();
  mdlg.showModal();
}
["mPrev", "mCur"].forEach((id) => $(id).addEventListener("input", meterPreview));
$("meterOpen").addEventListener("click", openMeter);
$("meterOpenHero").addEventListener("click", openMeter);
$("meterClose").addEventListener("click", () => mdlg.close());
mdlg.addEventListener("click", (e) => {
  if (e.target === mdlg) mdlg.close();
});

$("meterForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (isGuest()) {
    $("meterMsg").textContent = "Log in to save your meter reading.";
    return;
  }
  const num = (id) => ($(id).value === "" ? undefined : Number($(id).value));
  const prevCycle = state.summary && state.summary.cycle;
  const body = {
    prevReading: num("mPrev"),
    prevDate: $("mPrevDate").value,
    nextDate: $("mNextDate").value || undefined,
    curReading: num("mCur"),
    curAtMs: $("mCurAt").value ? new Date($("mCurAt").value).getTime() : undefined,
    billAmount: num("mAmt"),
    billKwh: num("mBillKwh"),
  };
  $("meterSave").disabled = true;
  try {
    const r = await API.put("/meter", body);
    // Accuracy check: when this re-syncs the same cycle, compare the typed reading with what the app expected.
    cycleNote = "";
    if (prevCycle && prevCycle.prevReading === body.prevReading && prevCycle.prevDate === body.prevDate) {
      const gap = body.curReading - prevCycle.estReading;
      const pct = prevCycle.estReading ? (Math.abs(gap) / Math.max(prevCycle.estReading - body.prevReading, 1)) * 100 : 0;
      cycleNote =
        Math.abs(gap) < 0.05
          ? "Last check: your meter matched the app's estimate."
          : `Last check: your meter was ${kwh(Math.abs(gap))} kWh ${gap > 0 ? "above" : "below"} the app's estimate (${pct.toFixed(1)}% of this cycle's kWh).`;
    }
    mdlg.close();
    await loadSummary();
    if (r.loggedPeriod) cycleNote += (cycleNote ? " " : "") + `Saved ${r.loggedPeriod} to the Monthly bill log.`;
    renderCycle(state.summary);
  } catch (err) {
    $("meterMsg").textContent = err.message;
  } finally {
    $("meterSave").disabled = false;
  }
});

$("meterClear").addEventListener("click", async () => {
  if (isGuest()) return;
  try {
    await API.del("/meter");
    cycleNote = "";
    mdlg.close();
    await loadSummary();
  } catch (err) {
    $("meterMsg").textContent = err.message;
  }
});
