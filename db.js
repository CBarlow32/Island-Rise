// Resolve the environment file relative to the app, even when it is launched
// from the parent workspace (for example, `node SRCA/index.js`).
require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const knex = require("knex");
const fs = require("fs");
const path = require("path");

// Shared PostgreSQL connection for the SRCA application
const db = knex({
    client: "pg",
    connection: {
        host: process.env.DB_HOST,
        port: Number(process.env.DB_PORT || 5432),
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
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
    pool: {
        min: 0,
        max: 5
    }
});

module.exports = db;
