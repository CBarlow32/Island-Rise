const express = require("express");
const path = require("path");
const db = require("./db");

const app = express();
const port = process.env.PORT || 3000;
if (process.env.TRUST_PROXY === "true") app.set("trust proxy", 1);

app.set("view engine", "ejs");

// On AWS, visitors reach the app through the load balancer, which passes the
// visitor's real IP address in the X-Forwarded-For header. Trusting that one
// hop lets req.ip (and the form's rate limit) see the real visitor instead of
// the load balancer. Set TRUST_PROXY=0 when running with no load balancer.
app.set("trust proxy", Number(process.env.TRUST_PROXY ?? 1));
app.set("views", path.join(__dirname, "views"));

app.use(express.static(path.join(__dirname, "public")));
app.use(express.urlencoded({ extended: true }));

const publicRouter = require("./routes/public")();
// The staff area is isolated from the public and field applications.
app.use("/admin", require("./routes/admin")({ publicRouter }));

// PUBLIC WEBSITE ROUTES (home, about, our work, get involved, ...) live in routes/public.js
app.use(publicRouter);

// FIELD APPLICATION ROUTES

// Field staff dashboard
app.get("/field/", (req, res) => {
    res.render("field/dashboard");
});

// Form for recording new field entries
// Retrieve projects and businesses for the field entry form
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
            businesses
        });

    } catch (error) {
        console.error(error.message);
        res.status(500).send("Unable to load projects and businesses.");
    }
});

// History of saved and submitted field entries
app.get("/field/history", (req, res) => {
    res.render("field/history");
});

// END FIELD APPLICATION ROUTES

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
    require("./services/email-outbox").startEmailWorker(db);
});
