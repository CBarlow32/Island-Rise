// Cache-busting for static files.
// index.js tells browsers to keep CSS/JS/images for a day, to save visitors'
// data on slow, costly connections. The catch: after an update, browsers keep
// using their old copy until it expires. assetUrl() adds a short fingerprint of
// the file's contents to its address (admin.css?v=3f2a9c1b7e). Browsers still
// cache it, but a changed file gets a new address, so they download it once,
// right away. Fingerprints are worked out once, when the app starts (a deploy
// restarts the app).
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// Static files live in public/; results are remembered after the first lookup.
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const cache = new Map();

// assetUrl("/admin/admin.css") -> "/admin/admin.css?v=3f2a9c1b7e"
function assetUrl(urlPath) {
    if (!cache.has(urlPath)) {
        let url = urlPath;
        try {
            const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(PUBLIC_DIR, urlPath))).digest("hex").slice(0, 10);
            url = `${urlPath}?v=${hash}`;
        } catch (_) { /* missing file: plain address, still works */ }
        cache.set(urlPath, url);
    }
    return cache.get(urlPath);
}

// Used by every page template through app.locals.assetUrl (set in index.js).
module.exports = { assetUrl };
