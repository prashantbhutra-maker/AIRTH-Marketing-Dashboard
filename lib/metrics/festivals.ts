/**
 * The Indian festival calendar, and why a date-aligned year-on-year is wrong
 * without it.
 *
 * Diwali 2025 fell on 20–21 October. Diwali 2026 falls on 8 November. Compare
 * 21 October in both years and you set an ordinary Wednesday against the
 * biggest shopping day of the previous year, then report a collapse. The
 * dashboard did exactly that, and the figures looked plausible enough to
 * believe: revenue up 84% while orders fell 49%.
 *
 * Hindu festivals follow a lunisolar calendar and drift roughly eleven days
 * earlier each year, snapping forward by a month when a leap month is
 * inserted. There is no arithmetic that recovers them from a Gregorian date,
 * so they are listed.
 *
 * ---------------------------------------------------------------------------
 * This list has to be maintained
 *
 * There is no free, reliable API for Indian festival dates, and a wrong Diwali
 * is worse than no Diwali — it would silently misalign the single most
 * important comparison of the year. So the dates are written down, dated, and
 * the coverage is checked at the bottom of this file: ask about a year outside
 * the range and the answer is "not known", never a guess.
 *
 * Extend it each year. Fifteen minutes of someone's time, once.
 */

export type FestivalKind = "shopping" | "religious" | "national" | "retail-event";

export type Festival = {
  date: string;
  name: string;
  kind: FestivalKind;
  /**
   * How much this moves purchase behaviour for a home-appliance D2C brand,
   * 1 to 3. Not a measure of cultural significance — Holi is a major festival
   * and a poor appliance-selling day.
   */
  weight: 1 | 2 | 3;
};

/**
 * Dates confirmed against published Indian calendars, October 2026.
 *
 * Multi-day festivals are listed on the day that actually carries the
 * commerce: Dhanteras rather than the whole Diwali week, because that is when
 * appliances are bought.
 */
const FESTIVALS: Festival[] = [
  // ---- 2023
  { date: "2023-10-24", name: "Dussehra", kind: "religious", weight: 2 },
  { date: "2023-11-10", name: "Dhanteras", kind: "shopping", weight: 3 },
  { date: "2023-11-12", name: "Diwali", kind: "shopping", weight: 3 },
  { date: "2023-12-25", name: "Christmas", kind: "national", weight: 1 },

  // ---- 2024
  { date: "2024-01-26", name: "Republic Day", kind: "national", weight: 2 },
  { date: "2024-03-25", name: "Holi", kind: "religious", weight: 1 },
  { date: "2024-08-15", name: "Independence Day", kind: "national", weight: 2 },
  { date: "2024-08-19", name: "Raksha Bandhan", kind: "religious", weight: 2 },
  { date: "2024-09-07", name: "Ganesh Chaturthi", kind: "religious", weight: 2 },
  { date: "2024-10-03", name: "Navratri begins", kind: "religious", weight: 2 },
  { date: "2024-10-12", name: "Dussehra", kind: "religious", weight: 2 },
  { date: "2024-10-29", name: "Dhanteras", kind: "shopping", weight: 3 },
  { date: "2024-10-31", name: "Diwali", kind: "shopping", weight: 3 },
  { date: "2024-11-29", name: "Black Friday", kind: "retail-event", weight: 2 },
  { date: "2024-12-25", name: "Christmas", kind: "national", weight: 1 },

  // ---- 2025
  { date: "2025-01-26", name: "Republic Day", kind: "national", weight: 2 },
  { date: "2025-03-14", name: "Holi", kind: "religious", weight: 1 },
  { date: "2025-08-09", name: "Raksha Bandhan", kind: "religious", weight: 2 },
  { date: "2025-08-15", name: "Independence Day", kind: "national", weight: 2 },
  { date: "2025-08-27", name: "Ganesh Chaturthi", kind: "religious", weight: 2 },
  { date: "2025-09-22", name: "Navratri begins", kind: "religious", weight: 2 },
  { date: "2025-10-02", name: "Dussehra", kind: "religious", weight: 2 },
  { date: "2025-10-18", name: "Dhanteras", kind: "shopping", weight: 3 },
  { date: "2025-10-20", name: "Diwali", kind: "shopping", weight: 3 },
  { date: "2025-11-28", name: "Black Friday", kind: "retail-event", weight: 2 },
  { date: "2025-12-25", name: "Christmas", kind: "national", weight: 1 },

  // ---- 2026
  { date: "2026-01-26", name: "Republic Day", kind: "national", weight: 2 },
  { date: "2026-03-03", name: "Holi", kind: "religious", weight: 1 },
  { date: "2026-08-15", name: "Independence Day", kind: "national", weight: 2 },
  { date: "2026-08-28", name: "Raksha Bandhan", kind: "religious", weight: 2 },
  { date: "2026-09-14", name: "Ganesh Chaturthi", kind: "religious", weight: 2 },
  { date: "2026-10-11", name: "Navratri begins", kind: "religious", weight: 2 },
  { date: "2026-10-20", name: "Dussehra", kind: "religious", weight: 2 },
  { date: "2026-11-06", name: "Dhanteras", kind: "shopping", weight: 3 },
  { date: "2026-11-08", name: "Diwali", kind: "shopping", weight: 3 },
  { date: "2026-11-27", name: "Black Friday", kind: "retail-event", weight: 2 },
  { date: "2026-12-25", name: "Christmas", kind: "national", weight: 1 },

  // ---- 2027
  { date: "2027-01-26", name: "Republic Day", kind: "national", weight: 2 },
  { date: "2027-03-22", name: "Holi", kind: "religious", weight: 1 },
  { date: "2027-08-15", name: "Independence Day", kind: "national", weight: 2 },
  { date: "2027-10-29", name: "Diwali", kind: "shopping", weight: 3 },
  { date: "2027-12-25", name: "Christmas", kind: "national", weight: 1 },
];

/** Years the list actually covers. Outside this, the answer is "not known". */
const COVERED_YEARS = new Set(FESTIVALS.map((f) => f.date.slice(0, 4)));

const BY_DATE = new Map<string, Festival[]>();
for (const festival of FESTIVALS) {
  const list = BY_DATE.get(festival.date) ?? [];
  list.push(festival);
  BY_DATE.set(festival.date, list);
}

/** Days either side of a festival that still carry its trade. */
const HALO_BEFORE = 3;
const HALO_AFTER = 1;

function addDays(iso: string, delta: number): string {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10);
}

/** Whether this date sits in a year the list covers. */
export function festivalYearKnown(iso: string): boolean {
  return COVERED_YEARS.has(iso.slice(0, 4));
}

/** Festivals falling exactly on a date. */
export function festivalsOn(iso: string): Festival[] {
  return BY_DATE.get(iso) ?? [];
}

/**
 * The festival a date belongs to, including the run-up.
 *
 * Appliances are bought in the days before Diwali, not on the day itself, so a
 * date three days out is still a Diwali date for the purpose of explaining its
 * revenue. The run-up is longer than the tail because that is how buying
 * actually distributes.
 */
export function festivalNear(iso: string): { festival: Festival; offset: number } | null {
  let best: { festival: Festival; offset: number } | null = null;
  for (let offset = -HALO_AFTER; offset <= HALO_BEFORE; offset++) {
    // offset > 0 means the festival is that many days ahead of this date.
    for (const festival of festivalsOn(addDays(iso, offset))) {
      if (!best || festival.weight > best.festival.weight) best = { festival, offset };
    }
  }
  return best;
}

/**
 * The matching festival date in another year.
 *
 * This is the function the year-on-year comparison needs. Asking for "Diwali,
 * one year back" returns 20 October 2025 rather than 8 November 2025, so the
 * comparison sets like against like instead of a festival against an ordinary
 * Wednesday.
 *
 * Returns null when the festival is not listed for that year, which is a
 * refusal rather than a fallback: silently comparing to the calendar date is
 * the behaviour this exists to prevent.
 */
export function sameFestivalIn(name: string, year: string): string | null {
  for (const festival of FESTIVALS) {
    if (festival.name === name && festival.date.slice(0, 4) === year) return festival.date;
  }
  return null;
}

/**
 * Aligns a date to its festival equivalent `yearsBack` years earlier.
 *
 * Returns the festival-aligned date when the date sits near a listed festival
 * and that festival is listed in the earlier year; otherwise null, and the
 * caller should fall back to the calendar date and say which it used.
 */
export function festivalAlignedDate(iso: string, yearsBack: number): { date: string; festival: string; shiftDays: number } | null {
  const near = festivalNear(iso);
  if (!near) return null;

  const targetYear = String(Number(iso.slice(0, 4)) - yearsBack);
  const priorFestival = sameFestivalIn(near.festival.name, targetYear);
  if (!priorFestival) return null;

  // Keep the same position relative to the festival: two days before Diwali
  // this year maps to two days before Diwali last year.
  const aligned = addDays(priorFestival, -near.offset);
  const [y1, m1, d1] = iso.split("-").map(Number);
  const [y2, m2, d2] = aligned.split("-").map(Number);
  const calendarEquivalent = Date.UTC(y1 - yearsBack, m1 - 1, d1);
  const shiftDays = Math.round((Date.UTC(y2, m2 - 1, d2) - calendarEquivalent) / 86_400_000);

  return { date: aligned, festival: near.festival.name, shiftDays };
}

/** A short label for a date, or null when nothing is near it. */
export function festivalLabel(iso: string): string | null {
  const near = festivalNear(iso);
  if (!near) return null;
  if (near.offset === 0) return near.festival.name;
  if (near.offset > 0) return `${near.festival.name} in ${near.offset}d`;
  return `${near.festival.name} +${-near.offset}d`;
}
