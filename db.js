// =====================================================================
// db.js: the one shared database connection (Knex query builder + PostgreSQL).
// Every route and service requires this file instead of opening its own
// connection, so the whole app shares one small pool of connections.
// =====================================================================
//
// Resolve the environment file relative to the app, even when it is launched
// from the parent workspace (for example, `node SRCA/index.js`).
require("dotenv").config({ path: require("path").join(__dirname, ".env") });

// Knex builds SQL for us and always sends values as parameters, never pasted
// into the SQL text, which protects every query from SQL injection.
const knex = require("knex");
const fs = require("fs");
const path = require("path");

// Shared PostgreSQL connection for the SRCA application
const db = knex({
    // Connection details come from environment variables so the same code runs
    // on a laptop (.env) and on AWS (Beanstalk properties from Secrets Manager).
    client: "pg",
    connection: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT || 5432),
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        // On AWS, DB_SSL=true encrypts traffic to RDS. rejectUnauthorized plus
        // Amazon's certificate bundle (database/certs/global-bundle.pem) makes sure
        // we are really talking to our RDS server, not an impostor.
        ssl: process.env.DB_SSL === "true"
            ? {
                rejectUnauthorized: true,
                ca: fs.readFileSync(
                    path.join(
                        __dirname,
                        "database",
                        "certs",
                        "global-bundle.pem"
                    ),
                    "utf8"
                )
            }
            : false
    },
    // Keep the pool small (up to 5 connections per server). RDS has a limited
    // number of connections, and Beanstalk may run several servers at once.
    // min: 0 lets idle connections close.
    pool: {
        min: 0,
        max: 5
    }
});

// Export the shared connection for the rest of the app.
module.exports = db;
