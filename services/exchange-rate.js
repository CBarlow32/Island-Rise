// US dollar -> Solomon Islands dollar exchange rate (external API, IS 403).
//
// The SERVER calls the API, not the visitor's browser, so the page stays small
// on slow connections. The rate is cached in memory for 12 hours, and if the
// API is down the site keeps working: it uses the last good rate, or hides the
// converter if it has never had one.
//
// API: ExchangeRate-API open access endpoint (free, no API key).
// Docs: https://www.exchangerate-api.com/docs/free  (attribution link required)

const RATE_URL = process.env.EXCHANGE_RATE_URL || "https://open.er-api.com/v6/latest/USD";
const CACHE_MS = 12 * 60 * 60 * 1000;   // keep a good rate for 12 hours
const RETRY_MS = 5 * 60 * 1000;         // after a failure, wait 5 minutes before trying again
const TIMEOUT_MS = 3000;                // never make a visitor wait more than 3 seconds

let cached = null;        // { rate, updatedAt, fetchedAt }
let lastFailureAt = 0;
let inFlight = null;      // share one request when many visitors arrive at once

// Calls the API once and checks the answer looks sane.
async function fetchRate() {
    const response = await fetch(RATE_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) throw new Error("HTTP " + response.status);

    const data = await response.json();
    const rate = data && data.rates ? Number(data.rates.SBD) : NaN;

    // Sanity checks so a bad response never shows a silly number
    if (data.result !== "success" || !Number.isFinite(rate) || rate <= 0 || rate > 1000) {
        throw new Error("Unexpected response from exchange rate API");
    }

    return {
        rate,
        updatedAt: data.time_last_update_unix ? new Date(data.time_last_update_unix * 1000) : new Date(),
        fetchedAt: Date.now()
    };
}

// Returns { rate, updatedAt } or null. Never throws.
async function getUsdToSbd() {
    const now = Date.now();
    if (cached && now - cached.fetchedAt < CACHE_MS) return cached;
    if (now - lastFailureAt < RETRY_MS) return cached;

    if (!inFlight) {
        inFlight = fetchRate()
            .then((result) => {
                cached = result;
                return cached;
            })
            .catch((error) => {
                lastFailureAt = Date.now();
                console.error("Exchange rate lookup failed:", error.message);
                return cached; // last good rate, or null
            })
            .finally(() => {
                inFlight = null;
            });
    }
    return inFlight;
}

// Used by the Get involved page (routes/public.js).
module.exports = { getUsdToSbd };
