/**
 * One name per place.
 *
 * Sessions come from GA4 and orders come from shipping addresses, and the two
 * do not agree on what cities are called. GA4 says Bengaluru; a customer types
 * Bangalore. Both are right, and the dashboard was carrying them as separate
 * rows: 4,969 sessions against 2 orders under one spelling, 51 orders against
 * no sessions under the other. City conversion rate was therefore meaningless
 * for exactly the cities that matter most — the large ones, which are the ones
 * with two names.
 *
 * Nothing here decides which spelling is "correct". It only ensures the two
 * sides land on the same key so they can be added together.
 */

/**
 * Cities carrying more than one name in this data.
 *
 * Keyed by the normalised alias, valued with the canonical form. Only entries
 * actually seen are listed — a speculative gazetteer would be a liability, since
 * a wrong merge silently combines two real places.
 */
const ALIASES: Record<string, string> = {
  bangalore: "Bengaluru",
  bangaloreurban: "Bengaluru",
  bengaluruurban: "Bengaluru",
  bombay: "Mumbai",
  madras: "Chennai",
  calcutta: "Kolkata",
  poona: "Pune",
  cochin: "Kochi",
  ernakulam: "Kochi",
  trivandrum: "Thiruvananthapuram",
  baroda: "Vadodara",
  mysore: "Mysuru",
  pondicherry: "Puducherry",
  allahabad: "Prayagraj",
  gurgaon: "Gurugram",
  gauhati: "Guwahati",
  simla: "Shimla",
  mangalore: "Mangaluru",
  belgaum: "Belagavi",
  hubli: "Hubballi",
  vizag: "Visakhapatnam",
  tirupur: "Tiruppur",
  trichy: "Tiruchirappalli",
  pandharpur: "Pandharpur",
};

/** Lowercase, strip punctuation and spacing, so "K.V.Rangareddy" meets "K V Rangareddy". */
const fold = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Title case, with punctuation treated as a word separator.
 *
 * Splitting on spaces alone left "K.V.Rangareddy" as a single word, which
 * title-cased to "K.v.rangareddy" and still did not match "K V Rangareddy" —
 * the two spellings of the same district that appear in this data.
 */
const titleCase = (value: string): string =>
  value
    .trim()
    .replace(/[._/\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .split(" ")
    .map((word) => (word.length <= 1 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1).toLowerCase()))
    .join(" ");

/**
 * The canonical name for a city.
 *
 * Case and punctuation differences are folded first — "CHENNAI", "chennai" and
 * "Chennai" were three rows — then known aliases are applied.
 */
export function canonicalCity(city: string | null | undefined): string {
  const raw = (city ?? "").trim();
  if (!raw) return "";
  const folded = fold(raw);
  if (!folded) return "";
  return ALIASES[folded] ?? titleCase(raw);
}

/** State names differ far less, but case and spacing still do. */
export function canonicalState(state: string | null | undefined): string {
  const raw = (state ?? "").trim();
  return raw ? titleCase(raw) : "";
}
