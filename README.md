# SRCA

## Run locally

From this project folder, install dependencies with `npm install`, configure `.env` using `.env.example`, and run:

```powershell
npm start
```

Open [http://localhost:3000](http://localhost:3000). Keep the terminal running while using the site; press Ctrl+C to stop the server. Running the app locally does not publish it on the internet.

If port 3000 is already in use, stop the other server or choose a different port in PowerShell:

```powershell
$env:PORT = 3001
npm start
```

Then open [http://localhost:3001](http://localhost:3001). The `PORT` setting remains in that terminal until it is changed or removed with `Remove-Item Env:PORT`.

From the parent `INTEX` folder, run `node SRCA/index.js` instead. `/health/ready` checks the database connection. The staff portal at `/admin/` needs the separate setup described in [ADMIN_SETUP.md](ADMIN_SETUP.md).

## Database build

The complete PostgreSQL schema and sample seed data are in [database/srca_schema.sql](database/srca_schema.sql). From the project folder, use `psql -d srca -f database/srca_schema.sql` to build a fresh database. **The script drops and rebuilds the `srca` schema, deleting all existing data and staff accounts in that schema.** It includes sample records and placeholder staff passwords.

For an existing database, back it up and review the targeted upgrade scripts in [scripts/migrations](scripts/migrations) rather than running the full build. Database and deployment documentation is in [docs](docs).

## Deploying email to AWS

Inquiry auto-replies, staff notifications and donor update newsletters need a one-time setup on AWS (database update, Amazon SES, DNS records and environment variables). Follow **[docs/AWS_EMAIL_SETUP.md](docs/AWS_EMAIL_SETUP.md)** step by step and fill in its sign-off checklist. Until it's done, emails wait safely in **Admin → Email activity**.
