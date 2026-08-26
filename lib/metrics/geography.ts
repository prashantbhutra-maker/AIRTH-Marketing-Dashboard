/**
 * Recognising Indian states in free text.
 *
 * Used to place a news headline on the map. Cities are included because
 * coverage almost always names the city rather than the state — "Delhi air
 * quality" and "smog in Gurugram" both need to land somewhere useful.
 *
 * This is deliberately conservative: an unmatched headline is tagged national
 * rather than guessed at. A wrongly-placed story is worse than an unplaced one,
 * because it would appear beside that state's sales figures and imply a link.
 */

/** Canonical state names, matching how Shiprocket and Shopify report them. */
export const STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa",
  "Gujarat", "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala",
  "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland",
  "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura",
  "Uttar Pradesh", "Uttarakhand", "West Bengal", "Delhi", "Jammu and Kashmir",
  "Ladakh", "Puducherry", "Chandigarh",
] as const;

export type IndianState = (typeof STATES)[number];

/**
 * Major cities mapped to their state, weighted toward places that appear in air
 * quality coverage and toward AIRTH's actual order geography.
 */
const CITY_TO_STATE: Record<string, IndianState> = {
  // NCR — dominates air quality reporting
  "new delhi": "Delhi", delhi: "Delhi", noida: "Uttar Pradesh", "greater noida": "Uttar Pradesh",
  ghaziabad: "Uttar Pradesh", gurugram: "Haryana", gurgaon: "Haryana", faridabad: "Haryana",
  sonipat: "Haryana", "ncr": "Delhi",

  mumbai: "Maharashtra", bombay: "Maharashtra", pune: "Maharashtra", thane: "Maharashtra",
  nagpur: "Maharashtra", nashik: "Maharashtra", "navi mumbai": "Maharashtra", aurangabad: "Maharashtra",

  bengaluru: "Karnataka", bangalore: "Karnataka", mysuru: "Karnataka", mysore: "Karnataka",
  mangaluru: "Karnataka", hubballi: "Karnataka",

  chennai: "Tamil Nadu", coimbatore: "Tamil Nadu", madurai: "Tamil Nadu",
  kanchipuram: "Tamil Nadu", tiruchirappalli: "Tamil Nadu", salem: "Tamil Nadu",

  hyderabad: "Telangana", warangal: "Telangana", secunderabad: "Telangana",
  visakhapatnam: "Andhra Pradesh", vijayawada: "Andhra Pradesh", guntur: "Andhra Pradesh",

  kolkata: "West Bengal", calcutta: "West Bengal", howrah: "West Bengal", siliguri: "West Bengal",
  asansol: "West Bengal", durgapur: "West Bengal",

  ahmedabad: "Gujarat", surat: "Gujarat", vadodara: "Gujarat", rajkot: "Gujarat",
  gandhinagar: "Gujarat", bhavnagar: "Gujarat",

  jaipur: "Rajasthan", jodhpur: "Rajasthan", udaipur: "Rajasthan", kota: "Rajasthan",
  bikaner: "Rajasthan", ajmer: "Rajasthan",

  lucknow: "Uttar Pradesh", kanpur: "Uttar Pradesh", varanasi: "Uttar Pradesh",
  agra: "Uttar Pradesh", meerut: "Uttar Pradesh", prayagraj: "Uttar Pradesh",
  allahabad: "Uttar Pradesh", bareilly: "Uttar Pradesh",

  patna: "Bihar", gaya: "Bihar", muzaffarpur: "Bihar",
  bhopal: "Madhya Pradesh", indore: "Madhya Pradesh", gwalior: "Madhya Pradesh", jabalpur: "Madhya Pradesh",
  chandigarh: "Chandigarh", ludhiana: "Punjab", amritsar: "Punjab", jalandhar: "Punjab", patiala: "Punjab",
  bathinda: "Punjab",
  kochi: "Kerala", cochin: "Kerala", thiruvananthapuram: "Kerala", kozhikode: "Kerala", thrissur: "Kerala",
  bhubaneswar: "Odisha", cuttack: "Odisha", rourkela: "Odisha",
  guwahati: "Assam", dispur: "Assam",
  ranchi: "Jharkhand", jamshedpur: "Jharkhand", dhanbad: "Jharkhand",
  raipur: "Chhattisgarh", bhilai: "Chhattisgarh",
  dehradun: "Uttarakhand", haridwar: "Uttarakhand", rishikesh: "Uttarakhand",
  shimla: "Himachal Pradesh", manali: "Himachal Pradesh",
  srinagar: "Jammu and Kashmir", jammu: "Jammu and Kashmir",
  panaji: "Goa", "goa": "Goa",
  puducherry: "Puducherry", pondicherry: "Puducherry",
};

/** Names that would otherwise match a state but usually mean something else. */
const AMBIGUOUS = new Set(["goa", "punjab", "manipur"]);

/**
 * Finds every Indian state referenced in a piece of text.
 *
 * Returns an empty array when nothing matches, which callers should treat as
 * national rather than defaulting to a state.
 */
export function statesInText(text: string): IndianState[] {
  if (!text) return [];
  const haystack = ` ${text.toLowerCase().replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ")} `;
  const found = new Set<IndianState>();

  for (const state of STATES) {
    const needle = ` ${state.toLowerCase()} `;
    if (haystack.includes(needle)) found.add(state);
  }

  for (const [city, state] of Object.entries(CITY_TO_STATE)) {
    // Word-boundary match, so "goa" does not fire inside "goal".
    if (haystack.includes(` ${city} `)) {
      if (AMBIGUOUS.has(city) && !haystack.includes(` ${city} `)) continue;
      found.add(state);
    }
  }

  return [...found];
}

/** Normalises a state name from commerce data onto the canonical spelling. */
export function canonicalState(value: string): IndianState | null {
  if (!value) return null;
  const cleaned = value.trim().toLowerCase();
  const direct = STATES.find((state) => state.toLowerCase() === cleaned);
  if (direct) return direct;

  const aliases: Record<string, IndianState> = {
    "nct of delhi": "Delhi",
    "national capital territory of delhi": "Delhi",
    orissa: "Odisha",
    pondicherry: "Puducherry",
    uttaranchal: "Uttarakhand",
    "jammu & kashmir": "Jammu and Kashmir",
    "j&k": "Jammu and Kashmir",
  };
  return aliases[cleaned] ?? CITY_TO_STATE[cleaned] ?? null;
}
