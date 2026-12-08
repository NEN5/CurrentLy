// Billing cycle, like Meralco's: it runs from the day after one meter reading to the next reading day,
// e.g. 26 Oct - 25 Nov 2026 (printed on the bill as "Billing Period"). Reading day = 25 by default.
//
// Meralco reads on a fixed schedule, but the real date can move by a day (the Nov 2026 bill prints the next
// reading as 26 Dec because 25 Dec is a holiday). The default of 25 is therefore a good approximation; if a
// user types the exact dates in the Meter reading dialog (services/meterCycle.js), those dates win.
//
// A cycle is named by the month it ENDS in, the same way the bill is dated: 26 Oct - 25 Nov = period '2026-11'.
// All dates are Philippine dates as 'YYYY-MM-DD' strings. Change the day with BILL_CYCLE_DAY (1-28) if needed.
const DAY_MS = 86400000;
const PH_OFFSET_MS = 8 * 3600 * 1000;
const READING_DAY = Math.min(Math.max(parseInt(process.env.BILL_CYCLE_DAY, 10) || 25, 1), 28);

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day, n) => ymd(Date.parse(day + "T00:00:00Z") + n * DAY_MS);
const diffDays = (a, b) => Math.round((Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / DAY_MS);
const phToday = () => ymd(Date.now() + PH_OFFSET_MS);
// The reading day of a month (monthIndex may be -1 or 12: Date.UTC rolls the year over).
const readingDate = (year, monthIndex) => ymd(Date.UTC(year, monthIndex, READING_DAY));

// The cycle that contains PH date `day`: { start, end, period, days }  (start and end both belong to it).
function cycleOf(day) {
  const y = Number(day.slice(0, 4)),
    m = Number(day.slice(5, 7)) - 1,
    d = Number(day.slice(8, 10));
  const endMonth = d <= READING_DAY ? m : m + 1;
  const end = readingDate(y, endMonth);
  const prevEnd = readingDate(y, endMonth - 1);
  return { start: addDays(prevEnd, 1), end, period: end.slice(0, 7), days: diffDays(end, prevEnd) };
}

// The cycle n cycles after (n > 0) or before (n < 0) the given one.
function shift(cycle, n) {
  const y = Number(cycle.end.slice(0, 4)),
    m = Number(cycle.end.slice(5, 7)) - 1;
  return cycleOf(readingDate(y, m + n));
}

module.exports = { READING_DAY, cycleOf, shift, addDays, diffDays, phToday };
