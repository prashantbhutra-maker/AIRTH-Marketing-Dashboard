/**
 * Air quality zones.
 *
 * Air is measured over an area; orders arrive from a shipping district. The two
 * are not the same granularity, and treating them as one produces nonsense in
 * both directions.
 *
 * This store's orders split Delhi across eight district rows — South West Delhi,
 * North West Delhi, West Delhi, South Delhi, New Delhi, East Delhi, Central
 * Delhi and plain Delhi — which together outsell Mumbai by some margin while
 * each looking modest on its own. Those districts share one atmosphere. Asking
 * an air quality API for eight readings of the same air would be eight times
 * the requests for one number, and would then compare each district's orders to
 * a reading that is really the whole city's.
 *
 * So a zone is the area a reading actually describes, and several order cities
 * map onto it. Delhi's districts collapse to Delhi. Gurgaon and Gurugram are the
 * same place under two spellings. Gautam Buddha Nagar is the district Noida
 * sits in, and the readings do not distinguish them.
 *
 * Coordinates are city centres, chosen deliberately rather than geocoded: a
 * geocoder asked for "Raigarh" returns a town in Chhattisgarh, 1,200km from the
 * Maharashtra district of the same name, and nothing on the screen would show
 * that the air being reported belongs to a different state.
 */

import { canonicalCity } from "@/lib/metrics/place";

export type AirZone = {
  /** Stable identifier, and the name shown. */
  zone: string;
  state: string;
  latitude: number;
  longitude: number;
  /** Order-city names that belong to this zone, canonicalised. */
  cities: string[];
};

/**
 * Zones covering the cities that produce most orders.
 *
 * Deliberately not exhaustive. A city without a zone simply has no air quality
 * data, which is honest; inventing a coordinate for it would attach the wrong
 * city's air to real orders, and that error is invisible once stored.
 */
export const AIR_ZONES: AirZone[] = [
  {
    zone: "Delhi", state: "Delhi", latitude: 28.61, longitude: 77.21,
    cities: [
      "Delhi", "New Delhi", "South Delhi", "South West Delhi", "North West Delhi",
      "West Delhi", "East Delhi", "Central Delhi", "North Delhi", "North East Delhi",
      "South East Delhi", "Shahdara",
    ],
  },
  {
    // Gurugram, Noida and Faridabad sit in three different cells of the model's
    // grid and return byte-identical readings: checked across 8-21 November
    // 2025, all fourteen days matched to two decimal places. They are one
    // series, so they are one zone. Keeping three would have tripled the
    // requests for a single number and put three different city names against
    // it on screen, which reads as three measurements and is not.
    //
    // Delhi and Ghaziabad do differ over the same fortnight, so they stay
    // separate — this is the model's actual resolution, not a rule about NCR.
    zone: "Gurugram–Noida–Faridabad", state: "Delhi NCR", latitude: 28.46, longitude: 77.03,
    cities: ["Gurugram", "Gurgaon", "Noida", "Gautam Buddha Nagar", "Greater Noida", "Faridabad"],
  },
  { zone: "Ghaziabad", state: "Uttar Pradesh", latitude: 28.67, longitude: 77.45, cities: ["Ghaziabad"] },
  { zone: "Mumbai", state: "Maharashtra", latitude: 19.08, longitude: 72.88, cities: ["Mumbai", "Mumbai Suburban", "Navi Mumbai"] },
  { zone: "Thane", state: "Maharashtra", latitude: 19.22, longitude: 72.98, cities: ["Thane"] },
  { zone: "Pune", state: "Maharashtra", latitude: 18.52, longitude: 73.86, cities: ["Pune", "Pimpri Chinchwad"] },
  { zone: "Ahmedabad", state: "Gujarat", latitude: 23.02, longitude: 72.57, cities: ["Ahmedabad"] },
  { zone: "Surat", state: "Gujarat", latitude: 21.17, longitude: 72.83, cities: ["Surat"] },
  { zone: "Vadodara", state: "Gujarat", latitude: 22.31, longitude: 73.18, cities: ["Vadodara"] },
  { zone: "Hyderabad", state: "Telangana", latitude: 17.39, longitude: 78.49, cities: ["Hyderabad", "K V Rangareddy", "Medchal Malkajgiri", "Rangareddy"] },
  { zone: "Bengaluru", state: "Karnataka", latitude: 12.97, longitude: 77.59, cities: ["Bengaluru", "Bangalore", "Bangalore Rural"] },
  { zone: "Chennai", state: "Tamil Nadu", latitude: 13.08, longitude: 80.27, cities: ["Chennai", "Tiruvallur", "Kanchipuram", "Chengalpattu"] },
  { zone: "Kolkata", state: "West Bengal", latitude: 22.57, longitude: 88.36, cities: ["Kolkata", "North 24 Parganas", "Howrah"] },
  { zone: "Lucknow", state: "Uttar Pradesh", latitude: 26.85, longitude: 80.95, cities: ["Lucknow"] },
  { zone: "Jaipur", state: "Rajasthan", latitude: 26.91, longitude: 75.79, cities: ["Jaipur"] },
  { zone: "Coimbatore", state: "Tamil Nadu", latitude: 11.02, longitude: 76.96, cities: ["Coimbatore"] },
  { zone: "Visakhapatnam", state: "Andhra Pradesh", latitude: 17.69, longitude: 83.22, cities: ["Visakhapatnam"] },
  { zone: "Kochi", state: "Kerala", latitude: 9.93, longitude: 76.27, cities: ["Kochi", "Ernakulam"] },
  { zone: "Chandigarh", state: "Chandigarh", latitude: 30.73, longitude: 76.78, cities: ["Chandigarh", "Mohali", "Panchkula"] },
  { zone: "Bhopal", state: "Madhya Pradesh", latitude: 23.26, longitude: 77.41, cities: ["Bhopal"] },
  { zone: "Indore", state: "Madhya Pradesh", latitude: 22.72, longitude: 75.86, cities: ["Indore"] },
  { zone: "Nagpur", state: "Maharashtra", latitude: 21.15, longitude: 79.09, cities: ["Nagpur"] },

  // Added because orders arrive from these states and no zone covered them.
  // Coverage follows where the business sells, not where the map has gaps —
  // every extra zone is another chance for the spike tracker to find an
  // air-quality story that is really just noise.
  { zone: "Ludhiana", state: "Punjab", latitude: 30.90, longitude: 75.86, cities: ["Ludhiana", "Amritsar", "Jalandhar", "Patiala"] },
  { zone: "Bhubaneswar", state: "Odisha", latitude: 20.30, longitude: 85.82, cities: ["Bhubaneswar", "Cuttack"] },
  { zone: "Guwahati", state: "Assam", latitude: 26.14, longitude: 91.74, cities: ["Guwahati", "Dispur"] },
  { zone: "Panaji", state: "Goa", latitude: 15.49, longitude: 73.83, cities: ["Panaji", "Panjim", "Margao", "Vasco Da Gama", "Mapusa"] },
  { zone: "Patna", state: "Bihar", latitude: 25.59, longitude: 85.14, cities: ["Patna"] },
];

/** Canonical order-city name to zone. Built once. */
const BY_CITY = new Map<string, AirZone>();
for (const zone of AIR_ZONES) {
  for (const city of zone.cities) BY_CITY.set(canonicalCity(city).toLowerCase(), zone);
}

/** The zone an order city belongs to, or null when it has no reading. */
export function zoneForCity(city: string | null | undefined): AirZone | null {
  const key = canonicalCity(city).toLowerCase();
  return key ? BY_CITY.get(key) ?? null : null;
}

/** Indian CPCB bands, on PM2.5 in µg/m³. */
export function categoryForPm25(pm25: number | null): string | null {
  if (pm25 === null || !Number.isFinite(pm25)) return null;
  if (pm25 <= 30) return "Good";
  if (pm25 <= 60) return "Satisfactory";
  if (pm25 <= 90) return "Moderate";
  if (pm25 <= 120) return "Poor";
  if (pm25 <= 250) return "Very Poor";
  return "Severe";
}
