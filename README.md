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
