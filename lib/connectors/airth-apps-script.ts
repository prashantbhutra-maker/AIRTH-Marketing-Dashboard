export async function fetchAIRTHDashboardData(days = 180) {
  const apiUrl = process.env.AIRTH_API_URL;
  const apiToken = process.env.AIRTH_API_TOKEN;

  if (!apiUrl || !apiToken) {
    throw new Error("AIRTH API connection is not configured.");
  }

  const url = new URL(apiUrl);
  url.searchParams.set("action", "data");
  url.searchParams.set("days", String(days));
  url.searchParams.set("token", apiToken);

  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`AIRTH API returned HTTP ${response.status}.`);

  const payload = await response.json();
  if (!payload.ok) throw new Error(payload.error || "AIRTH API request failed.");
  return payload;
}
