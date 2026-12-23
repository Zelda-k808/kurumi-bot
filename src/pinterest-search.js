/**
 * Pinterest image search — lightweight lazy scraper (no API key, no Puppeteer).
 *
 * Uses Pinterest's internal `BaseSearchResource` API endpoint.
 * Flow: fetch search page → extract cookies + CSRF token → POST to internal API.
 *
 * Design: fetches only one API page (~25 results) at a time. The caller asks
 * for a specific number of *valid* images and the module validates each URL
 * with a fast HEAD request, fetching more from Pinterest if too many are dead.
 *
 * Usage:
 *   const pinterest = require("./pinterest-search");
 *   const session = await pinterest.createSession("sunset");
 *   const page1   = await pinterest.fetchPage(session, 12);
 *   // page1 → { images: [...], hasMore: true }
 *   const page2   = await pinterest.fetchPage(session, 12);
 */

const https = require("https");
const http = require("http");
const zlib = require("zlib");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/125.0.0.0 Safari/537.36";

/* ─── Low-level HTTP helpers ──────────────────────────────────────────── */

function _httpsRequest(method, urlStr, headers, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === "https:" ? https : http;

    const req = mod.request(url, { method, headers, timeout: 15_000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        const next = new URL(res.headers.location, urlStr).href;
        res.resume();
        return _httpsRequest(method, next, headers, body).then(resolve, reject);
      }

      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        const ce = res.headers["content-encoding"];
        const finish = (d) => resolve({ status: res.statusCode, headers: res.headers, body: d.toString("utf-8") });

        if (ce === "gzip") zlib.gunzip(buf, (e, r) => finish(e ? buf : r));
        else if (ce === "br") zlib.brotliDecompress(buf, (e, r) => finish(e ? buf : r));
        else if (ce === "deflate") zlib.inflate(buf, (e, r) => { if (e) zlib.inflateRaw(buf, (e2, r2) => finish(e2 ? buf : r2)); else finish(r); });
        else finish(buf);
      });
      res.on("error", reject);
    });

    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")); });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Fast HEAD check — returns true if the URL responds 200 with an image content-type.
 * Times out after 4 seconds to avoid blocking.
 */
function _isImageAlive(urlStr) {
  return new Promise((resolve) => {
    try {
      const url = new URL(urlStr);
      const mod = url.protocol === "https:" ? https : http;
      const req = mod.request(url, { method: "HEAD", timeout: 4000 }, (res) => {
        res.resume();
        const ct = res.headers["content-type"] || "";
        resolve(res.statusCode === 200 && ct.startsWith("image/"));
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => { req.destroy(); resolve(false); });
      req.end();
    } catch (_) {
      resolve(false);
    }
  });
}

/**
 * Validate a batch of image objects in parallel.
 * Returns only the ones whose URLs are actually alive.
 */
async function _filterAlive(images) {
  const checks = await Promise.all(images.map((img) => _isImageAlive(img.url)));
  return images.filter((_, i) => checks[i]);
}

/* ─── Session management ──────────────────────────────────────────────── */

/**
 * Create a Pinterest search session. This fetches the search page to get
 * cookies + CSRF, which are reused for all subsequent API calls.
 *
 * @param {string} query — search keywords
 * @returns {Promise<object>} session object (pass to fetchPage)
 */
async function createSession(query) {
  const res = await _httpsRequest(
    "GET",
    `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(query)}`,
    { "User-Agent": USER_AGENT, Accept: "text/html", "Accept-Language": "en-US,en;q=0.9", "Accept-Encoding": "identity" }
  );

  if (res.status !== 200) throw new Error(`Pinterest page returned HTTP ${res.status}`);

  const setCookies = res.headers["set-cookie"];
  const cookies = [];
  if (setCookies) {
    (Array.isArray(setCookies) ? setCookies : [setCookies]).forEach((sc) => cookies.push(sc.split(";")[0].trim()));
  }
  const cookieStr = cookies.join("; ");
  const csrf = (cookieStr.match(/csrftoken=([^;]+)/) || [])[1] || "";
  const appVersion = (res.body.match(/"appVersion":"([^"]+)"/) || [])[1] || "";

  if (!csrf) throw new Error("No CSRF token from Pinterest");

  return {
    query,
    cookieStr,
    csrf,
    appVersion,
    bookmark: "",          // Pinterest pagination bookmark
    exhausted: false,      // true when Pinterest has no more results
    _buffer: [],           // internal buffer of un-served validated images
  };
}

/* ─── Internal API call ───────────────────────────────────────────────── */

/**
 * Call Pinterest API for the next raw batch (~25 pins).
 * Populates session._buffer with validated images.
 */
async function _fetchRawBatch(session) {
  if (session.exhausted) return;

  const data = JSON.stringify({
    options: {
      query: session.query,
      redux_normalize_feed: true,
      scope: "pins",
      page_size: 25,
      bookmarks: [session.bookmark || ""],
      field_set_key: "unauth_react",
      no_fetch_context_on_resource: false,
    },
    context: {},
  });

  const formBody =
    `source_url=${encodeURIComponent(`/search/pins/?q=${encodeURIComponent(session.query)}`)}` +
    `&data=${encodeURIComponent(data)}`;

  const res = await _httpsRequest(
    "POST",
    "https://www.pinterest.com/resource/BaseSearchResource/get/",
    {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "Accept-Language": "en-US,en;q=0.9",
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Requested-With": "XMLHttpRequest",
      "X-CSRFToken": session.csrf,
      "X-Pinterest-AppState": "active",
      "X-APP-VERSION": session.appVersion,
      Cookie: session.cookieStr,
      Referer: `https://www.pinterest.com/search/pins/?q=${encodeURIComponent(session.query)}`,
      Origin: "https://www.pinterest.com",
    },
    formBody
  );

  if (res.status !== 200) {
    console.warn(`[pinterest] API returned HTTP ${res.status}`);
    session.exhausted = true;
    return;
  }

  const json = JSON.parse(res.body);

  // Walk response tree to collect pin images
  const rawPins = [];
  const seen = new Set(session._buffer.map((img) => img.url));

  function walk(obj, depth) {
    if (depth > 12 || !obj || typeof obj !== "object" || rawPins.length > 60) return;
    if (obj.images && (obj.images.originals || obj.images["564x"] || obj.images["236x"])) {
      const img = obj.images.originals || obj.images["564x"] || obj.images["236x"];
      if (img?.url) {
        // Upgrade to original quality — replace any size prefix with /originals/
        const originalUrl = img.url.replace(/\/\d+x\//, "/originals/");
        if (!seen.has(originalUrl)) {
          seen.add(originalUrl);
          rawPins.push({
            url: originalUrl,
            title: obj.grid_title || obj.title || obj.description || "",
            pinUrl: obj.id ? `https://www.pinterest.com/pin/${obj.id}/` : "",
          });
        }
      }
      return;
    }
    const keys = Array.isArray(obj) ? obj.map((_, i) => i) : Object.keys(obj);
    for (const k of keys) { try { walk(obj[k], depth + 1); } catch (_) {} }
  }
  walk(json, 0);

  // Update bookmark for next page
  let nextBookmark = null;
  try { const rb = json.resource_response?.bookmark; if (rb && rb !== "-end-") nextBookmark = rb; } catch (_) {}
  try { const rb = json.resource?.data?.bookmark; if (rb && rb !== "-end-") nextBookmark = nextBookmark || rb; } catch (_) {}

  if (!nextBookmark || rawPins.length === 0) {
    session.exhausted = true;
  } else {
    session.bookmark = nextBookmark;
  }

  // Validate that images are alive (parallel HEAD checks)
  if (rawPins.length > 0) {
    const alive = await _filterAlive(rawPins);
    session._buffer.push(...alive);
  }
}

/* ─── Public: fetch a page of validated images ────────────────────────── */

/**
 * Get the next `count` validated images from Pinterest.
 * Fetches from Pinterest's API only as needed (lazy).
 *
 * @param {object} session — from createSession()
 * @param {number} [count=12] — how many valid images to return
 * @returns {Promise<{ images: Array<{url,title,pinUrl}>, hasMore: boolean }>}
 */
async function fetchPage(session, count = 12) {
  // Keep fetching raw batches until we have enough validated images or Pinterest runs out
  const MAX_FETCHES = 4; // safety cap — don't hammer the API
  let fetches = 0;

  while (session._buffer.length < count && !session.exhausted && fetches < MAX_FETCHES) {
    await _fetchRawBatch(session);
    fetches++;
    // Small delay between requests
    if (!session.exhausted && session._buffer.length < count && fetches < MAX_FETCHES) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Drain `count` images from the buffer
  const images = session._buffer.splice(0, count);
  const hasMore = session._buffer.length > 0 || !session.exhausted;

  return { images, hasMore };
}

module.exports = { createSession, fetchPage };
