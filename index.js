// =====================================================================
// index.js: the starting point of the SR&C web application.
// One Express server runs all three parts of the project:
//   * the public website for donors and partners  (routes/public.js)
//   * the staff admin site at /admin              (routes/admin.js)
//   * the offline-first field app at /field, with its sync API at /api/field
// Run it with `npm start` (AWS Elastic Beanstalk runs the same command).
// Settings such as database details and secrets come from environment
// variables (a local .env file, or Beanstalk environment properties on AWS).
// =====================================================================
//
// Load the libraries and our own modules the server needs.
const express = require("express");
const path = require("path");
const db = require("./db");
const fieldRoutes = require("./routes/field");
const {
    authConfigured,
    createStaffSession,
    requireStaff
} = require("./services/staff-auth");

// Create the Express app. Beanstalk tells us which port to use through PORT;
// locally we fall back to 3000.
const app = express();
const port = process.env.PORT || 3000;

// Pages are EJS templates in the views/ folder, rendered on the server so
// they work on low-cost phones even with JavaScript turned off.
app.set("view engine", "ejs");

// The public site's stylesheet is placed directly inside every page (see
// views/public/partials/header.ejs) instead of loaded as a separate file.
// On slow 3G each extra request costs ~2 seconds before anything shows, so
// this is what gets the main content readable well inside the brief's
// 5-second target. The file is read once at startup: restart the app after
// editing public/site/site.css. (Gzipped it is only ~5 KB per page.)
const fs = require("fs");
// Versioned addresses for cached static files (services/asset-version.js), so
// browsers pick up a changed stylesheet right away without losing the caching.
app.locals.assetUrl = require("./services/asset-version").assetUrl;
app.locals.siteCss = fs.readFileSync(path.join(__dirname, "public", "site", "site.css"), "utf8")
    .replace(/<\/style/gi, "<\\/style"); // never let the CSS close the <style> tag early

// On AWS, visitors reach the app through the load balancer, which passes the
// visitor's real IP address and the original protocol (HTTPS) in X-Forwarded-*
// headers. Trusting that one hop lets:
//   * the inquiry form's rate limit see each visitor's real IP, and
//   * the staff login's secure cookie work (it is only sent over HTTPS).
// On by default. Set TRUST_PROXY=false (or 0) only when running with no load balancer.
const trustProxy = String(process.env.TRUST_PROXY ?? "true").trim().toLowerCase();
app.set("trust proxy", trustProxy === "false" || trustProxy === "0" ? false : 1);
app.set("views", path.join(__dirname, "views"));

// Don't announce the server software ("X-Powered-By: Express") to attackers.
app.disable("x-powered-by");

// Browser security headers on EVERY page (public site, field app and files),
// not only the admin site: HSTS (always use HTTPS), no framing by other sites,
// no MIME sniffing, and a Content Security Policy listing the only places
// pages may load from. Outside sources are limited to the impact map: Leaflet
// from unpkg.com and map tiles from OpenStreetMap. The admin router adds its
// own (stricter) Helmet defaults on top.
const mediaOrigin = (() => {
    try { return process.env.MEDIA_BASE_URL ? new URL(process.env.MEDIA_BASE_URL).origin : null; } catch (_) { return null; }
})();
app.use(require("helmet")({
    referrerPolicy: {
        policy: "strict-origin-when-cross-origin"
    },
    contentSecurityPolicy: {
        directives: {
            "default-src": ["'self'"],
            "script-src": ["'self'", "https://unpkg.com"],
            "style-src": ["'self'", "'unsafe-inline'", "https://unpkg.com"],
            "img-src": ["'self'", "data:", "blob:", "https://tile.openstreetmap.org", "https://unpkg.com", ...(mediaOrigin ? [mediaOrigin] : [])],
            "media-src": ["'self'", ...(mediaOrigin ? [mediaOrigin] : [])],
            "font-src": ["'self'"],
            "connect-src": ["'self'"],
            "worker-src": ["'self'"],
            "manifest-src": ["'self'"],
            "object-src": ["'none'"],
            "frame-ancestors": ["'none'"],
            "base-uri": ["'self'"],
            "form-action": ["'self'"]
        }
    }
}));

// Compress pages, CSS and JS (gzip). The brief's slow-3G target (main content
// readable within 5 seconds) depends on this: it cuts the text we send by ~70%.
// Images (WebP) and fonts (WOFF2) are already compressed, so they are skipped.
app.use(require("compression")());

// Cache static files (CSS, JS, images, fonts) in the browser for a day, so
// visitors on costly data don't download them again on every page.
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));
// Browsers ask for /favicon.ico and /robots.txt at the site root; serve both
// instead of returning "not found".
app.get("/favicon.ico", (req, res) => res.sendFile(path.join(__dirname, "public", "site", "img", "brand", "favicon.ico"), { maxAge: "7d" }));
// Search engines may list the public site, but not the staff, field or API areas.
app.get("/robots.txt", (req, res) => res.type("text/plain").send("User-agent: *\nDisallow: /admin\nDisallow: /field\nDisallow: /api\n"));
// Read submitted HTML forms (application/x-www-form-urlencoded) into req.body.
app.use(express.urlencoded({ extended: true }));

// Build the public router once and share it with the admin site, which
// reuses the real public pages to preview staff drafts before publishing.
const publicRouter = require("./routes/public")();
// The staff area is isolated from the public and field applications.
app.use("/admin", require("./routes/admin")({ publicRouter }));

// PUBLIC WEBSITE ROUTES (home, about, our work, get involved, ...) live in routes/public.js
app.use(publicRouter);

// FIELD APPLICATION ROUTES
// Every /field page is staff-only and must never be cached by the browser
// or a shared proxy, because it shows signed-in information. If the login
// secrets are missing we show a friendly "unavailable" page instead of
// running without security.
// Require configured authentication for field staff.
app.use("/field", (req, res, next) => {
    res.set("Cache-Control", "no-store");

    if (!authConfigured()) {
        return res.status(503).render("admin/unavailable");
    }

    next();
});

// Reuse the existing staff login session.
app.use("/field", createStaffSession(db));

// Restrict field access to authorized staff roles.
app.use("/field", requireStaff(db, [
    "admin",
    "editor",
    "field"
]));

// Identify authenticated field responses.
app.use("/field", (req, res, next) => {
    res.set("X-Field-Staff-Id", String(req.staff.staff_id));
    next();
});

// Field staff dashboard
app.get("/field/", (req, res) => {
    res.render("field/dashboard", {
        staffId: req.staff.staff_id,
        csrfToken: req.session.csrf
    });
});

// Form for recording new field entries
// Retrieve projects and businesses for the field entry form
// Projects and businesses are sent with the page so the phone can save them
// and fill the form even when there is no signal later (offline first).
app.get("/field/new-entry", async (req, res) => {
    try {
    const projects = await db("srca.project as p")
        .join("srca.pillar as pl", "p.pillar_id", "pl.pillar_id")
        .join("srca.program as pg", "p.program_id", "pg.program_id")
        .select(
            "p.project_id",
            "p.project_name",
            "p.latitude",
            "p.longitude",
            "pl.pillar_name",
            "pg.program_name",
            "pg.people_label",
            "pg.unit_label"
        )
        .orderBy("p.project_name");

        const businesses = await db("srca.business as b")
            .join("srca.pillar as pl", "b.pillar_id", "pl.pillar_id")
            .select(
                "b.business_id",
                "b.business_name",
                "b.latitude",
                "b.longitude",
                "pl.pillar_name"
            )
            .orderBy("b.business_name");

            res.render("field/new-entry", {
                projects,
                businesses,
                staffId: req.staff.staff_id
            });

    } catch (error) {
        console.error(error.message);
        res.status(500).send("Unable to load projects and businesses.");
    }
});

// History of saved and submitted field entries
app.get("/field/history", (req, res) => {
    res.render("field/history", {
        staffId: req.staff.staff_id
    });
});

// Sign out of the field application.
// The field app signs out with a fetch() call, so the CSRF token travels in a
// request header instead of a hidden form field.
app.post("/field/logout", (req, res) => {
    const expected = req.session.csrf;

    if (
        !expected ||
        req.get("X-CSRF-Token") !== expected
    ) {
        return res.status(403).json({
            error: "Invalid security token."
        });
    }

    req.session.destroy(error => {
        if (error) {
            return res.status(500).json({
                error: "Unable to sign out."
            });
        }

        res.clearCookie("srca.staff.sid", {
            path: "/"
        });

        res.json({ success: true });
    });
});

// END FIELD APPLICATION ROUTES

// The field app's sync API (routes/field.js). The phone sends entries here
// when a connection returns. Same checks as the /field pages, but errors are
// returned as JSON because the caller is JavaScript, not a person.
// Protected field synchronization API.
app.use("/api/field", (req, res, next) => {
    res.set("Cache-Control", "no-store");

    if (!authConfigured()) {
        return res.status(503).json({
            error: "Staff authentication is unavailable."
        });
    }

    next();
});

app.use("/api/field", createStaffSession(db));

app.use("/api/field", requireStaff(db, [
    "admin",
    "editor",
    "field"
], true));

// Accept JSON bodies up to 100 KB: one batch of field entries. Photos are
// uploaded separately, so a large body here means something is wrong.
app.use(
    "/api/field",
    express.json({ limit: "100kb" }),
    fieldRoutes
);

// Health check for the AWS load balancer: answers quickly without touching
// the database, so a slow database never makes Beanstalk replace a server.
app.get("/health", (req, res) => {
    res.status(200).json({ status: "healthy" });
});

// Verify that the application can connect to PostgreSQL
app.get("/health/ready", async (req, res) => {
    try {
        await db.raw("SELECT 1");

        res.status(200).json({
            status: "ready",
            database: "connected"
        });
    } catch (error) {
        console.error("Database connection failed:", error.message);

        res.status(503).json({
            status: "not ready",
            database: "disconnected"
        });
    }
});

// Friendly "page not found" for anything no route above handled (keep this last)
app.use((req, res) => {
    res.status(404).render("public/404", {
        title: "Page not found",
        currentPath: req.path,
        showDemoNotice: process.env.PUBLIC_DEMO_NOTICE !== "false",
        siteAsOf: null
    });
});

// Start listening. "0.0.0.0" accepts connections from the load balancer,
// not only from this machine.
app.listen(port, "0.0.0.0", (error) => {
    if (error) {
        if (error.code === "EADDRINUSE") {
            console.error(`Port ${port} is already in use. Stop the other server or choose another PORT.`);
        } else {
            console.error(`Unable to start the server: ${error.message}`);
        }
        process.exitCode = 1;
        return;
    }
    console.log(`Server running at http://localhost:${port}`);
    // Background job that sends queued emails (auto-replies, staff notices).
    // Emails wait in the database, so nothing is lost if email is down.
    require("./services/email-outbox").startEmailWorker(db);
    // Fill in AI suggestions for any inquiries missing one (sample data, or ones
    // that arrived while the AI was down). Background, capped, never blocks startup.
    require("./services/ai-triage").triagePendingInBackground();
});
