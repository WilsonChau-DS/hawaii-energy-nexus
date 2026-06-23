// fred-proxy.js
// ---------------------------------------------------------------------------
// Tiny serverless proxy for the FRED *and* EIA APIs so a browser dashboard can
// read real St. Louis Fed + U.S. EIA data WITHOUT (a) exposing API keys or
// (b) hitting CORS. One endpoint, two upstreams (routed by query param).
//
// WHY THIS IS NEEDED
//   - FRED's JSON API requires an api_key and sends no CORS header.
//   - EIA's API v2 requires an api_key (no no-key path at all).
//   - Putting either key in client JS would leak it to every visitor.
//   This function holds both keys server-side (env vars) and adds permissive CORS.
//
// ROUTING
//   FRED:  <proxy>?series_id=DCOILWTICO&file_type=json
//   EIA :  <proxy>?eia_series=EMM_EPMR_PTE_R50_DPG        (weekly PADD 5 gasoline)
//          (optional &eia_key=... overrides the server env key)
//
// DEPLOY (pick one)
//   Vercel    : put this at /api/data.js, set env FRED_API_KEY + EIA_API_KEY.
//               -> proxy URL = https://<app>.vercel.app/api/data
//   Netlify   : netlify/functions/data.js (rename `handler` export), set env.
//   Cloudflare Workers / Deno Deploy: use the `fetch` handler at the bottom.
//
//   Then in the dashboard: Settings -> "Data proxy URL" = your deployed URL.
//
// Free keys:
//   FRED -> https://fred.stlouisfed.org/docs/api/api_key.html
//   EIA  -> https://www.eia.gov/opendata/register.php
// ---------------------------------------------------------------------------

const FRED_BASE = "https://api.stlouisfed.org/fred/series/observations";
const EIA_BASE  = "https://api.eia.gov/v2/seriesid/"; // legacy-series-id passthrough (maps v1 IDs)

// Allow-list the series this project uses (prevents the proxy being abused as an
// open relay). Add IDs here as the project grows.
const ALLOWED_FRED = new Set([
  "APUS49F7471A", // Hawaii gasoline, all types ($/gal) - BLS via FRED
  "DCOILWTICO",   // WTI crude spot ($/bbl)
  "DCOILBRENTEU", // Brent crude spot ($/bbl)
  "POILDUBUSDM",  // Dubai crude, monthly (IMF via FRED)
  "CPIAUCSL",     // US CPI, all items
  "DHHNGSP",      // Henry Hub natural gas spot
]);
const ALLOWED_EIA = new Set([
  "EMM_EPMR_PTE_R50_DPG",     // Weekly West Coast (PADD 5) Regular gasoline ($/gal)  <- dashboard anchor proxy
  "EMM_EPM0_PTE_R50_DPG",     // Weekly West Coast (PADD 5) All Grades All Formulations
  "EMD_EPD2D_PTE_R50_DPG",    // Weekly West Coast (PADD 5) No 2 Diesel
]);

// ----- FRED upstream -------------------------------------------------------
async function getFred(seriesId, { startDate } = {}) {
  if (!ALLOWED_FRED.has(seriesId)) {
    return { status: 400, body: { error: "series_id not allowed", series_id: seriesId } };
  }
  const key = process.env.FRED_API_KEY;
  if (!key) return { status: 500, body: { error: "FRED_API_KEY not configured on server" } };

  const url = new URL(FRED_BASE);
  url.searchParams.set("series_id", seriesId);
  url.searchParams.set("api_key", key);
  url.searchParams.set("file_type", "json");
  url.searchParams.set("sort_order", "asc");
  if (startDate) url.searchParams.set("observation_start", startDate);

  const r = await fetch(url.toString());
  if (!r.ok) return { status: r.status, body: { error: "FRED upstream error", status: r.status } };
  const j = await r.json();
  return { status: 200, body: { series_id: seriesId, observations: j.observations || [] } };
}

// ----- EIA upstream --------------------------------------------------------
// Returns the SAME envelope shape the EIA API v2 sends: { response: { data:[{period,value},...] } }
// so the dashboard's parseEiaJson() works whether it hit the proxy or EIA directly.
async function getEia(seriesId, { eiaKeyOverride } = {}) {
  if (!ALLOWED_EIA.has(seriesId)) {
    return { status: 400, body: { error: "eia_series not allowed", eia_series: seriesId } };
  }
  const key = eiaKeyOverride || process.env.EIA_API_KEY;
  if (!key) return { status: 500, body: { error: "EIA_API_KEY not configured on server" } };

  const url = new URL(EIA_BASE + encodeURIComponent(seriesId));
  url.searchParams.set("api_key", key);
  url.searchParams.set("sort[0][column]", "period");
  url.searchParams.set("sort[0][direction]", "desc");
  url.searchParams.set("length", "400"); // ~7.5 yrs of weekly data is plenty for the bridge + sparkline

  const r = await fetch(url.toString());
  if (!r.ok) return { status: r.status, body: { error: "EIA upstream error", status: r.status } };
  const j = await r.json();
  const data = (j && j.response && Array.isArray(j.response.data)) ? j.response.data : [];
  return { status: 200, body: { response: { data } } };
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "public, max-age=3600", // both feeds update slowly; cache 1h
};

/* ----- Vercel / Next.js API route (default export) ----- */
export default async function handler(req, res) {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === "OPTIONS") return res.status(204).end();

  const eiaSeries = (req.query.eia_series || "").toString();
  const fredSeries = (req.query.series_id || "").toString();
  try {
    if (eiaSeries) {
      const eiaKeyOverride = (req.query.eia_key || "").toString() || undefined;
      const { status, body } = await getEia(eiaSeries, { eiaKeyOverride });
      return res.status(status).json(body);
    }
    if (fredSeries) {
      const startDate = (req.query.observation_start || "").toString() || undefined;
      const { status, body } = await getFred(fredSeries, { startDate });
      return res.status(status).json(body);
    }
    return res.status(400).json({ error: "series_id (FRED) or eia_series (EIA) required" });
  } catch (e) {
    res.status(502).json({ error: "proxy failure", detail: String(e) });
  }
}

/* ----- Cloudflare Workers / Deno Deploy (Fetch handler) -----
   Uncomment to use instead of the Vercel export above.

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const { searchParams } = new URL(request.url);
    const eiaSeries = searchParams.get("eia_series") || "";
    const fredSeries = searchParams.get("series_id") || "";
    const J = (body, status) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
    try {
      if (eiaSeries) {
        const { status, body } = await getEia(eiaSeries, { eiaKeyOverride: searchParams.get("eia_key") || undefined });
        return J(body, status);
      }
      if (fredSeries) {
        const { status, body } = await getFred(fredSeries, { startDate: searchParams.get("observation_start") || undefined });
        return J(body, status);
      }
      return J({ error: "series_id (FRED) or eia_series (EIA) required" }, 400);
    } catch (e) {
      return J({ error: "proxy failure", detail: String(e) }, 502);
    }
  }
};
*/
