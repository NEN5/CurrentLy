// Meter-reading cycle (dashboard > Meter reading). The numbers it produces are added to GET /api/sensor-data/summary
// as `cycle`; see services/meterCycle.js for how they are calculated.
const router = require("express").Router();
const requireAuth = require("../middleware/requireAuth");
const cycle = require("../services/meterCycle");

// PUT /api/meter
// { prevReading, prevDate: 'YYYY-MM-DD', curReading, curAtMs?, nextDate?, billAmount?, billKwh? }
router.put("/", requireAuth, async (req, res) => {
  try {
    const { error, value } = cycle.validate(req.body);
    if (error) return res.status(400).json({ error });
    const out = await cycle.save(req.user.id, value);
    res.json({ ok: true, loggedPeriod: out.loggedPeriod, yourRate: value.yourRate });
  } catch (err) {
    console.error("meter save failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

// DELETE /api/meter   -> forget the cycle (back to the plain meter total)
router.delete("/", requireAuth, async (req, res) => {
  try {
    res.json({ ok: true, ...(await cycle.clear(req.user.id)) });
  } catch (err) {
    console.error("meter clear failed:", err.message);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;
