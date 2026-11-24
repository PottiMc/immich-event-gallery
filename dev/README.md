# Local test environment

A real Immich (without machine learning) and [Mailpit](https://mailpit.axllent.org/) in Docker, plus the portal run
from source. Sample albums, shares and an inbox for guest uploads are created automatically. Needs Docker Desktop
and Node.js; about 1.5 GB RAM.

```powershell
.\dev\start.ps1            # start Docker, set up Immich, build and start the portal
.\dev\start.ps1 -NoBuild   # same without rebuilding
.\dev\stop.ps1             # stop Docker, keep the data
.\dev\stop.ps1 -Reset      # stop and delete everything
```

The portal runs in the foreground; stop it with Ctrl+C. It reads only `dev/.env.dev` (written by `dev/setup.mjs`),
never `app/.env`, and keeps its data in `dev/data/`. Both are gitignored.

| What | Where | Login |
|---|---|---|
| Portal (guests) | http://localhost:3200 | see the passwords below |
| Admin | http://localhost:3201 | `eg-dev-admin` |
| Immich | http://localhost:2285 | `admin@example.com` / `eg-dev-admin` |
| Mailpit (every e-mail the portal sends) | http://localhost:8025 | – |

| Password | Opens |
|---|---|
| `weinwanderung-4827` | "Weinwanderung Mosel", view only |
| `weinwanderung-4827-upload` | the same album with *Add photos* |
| `sommerfest-5150-upload` | "Sommerfest" with *Add photos* and no view-only share, so *Share album* is hidden |

The album "Gäste-Uploads" is the inbox; its share is already chosen on the admin page. Guest uploads land there,
and Mailpit shows the e-mail to the operator.

`dev/setup.mjs` can be run again at any time; it reuses the admin, API key, albums and shares that exist. Sample
photos come from picsum.photos (Unsplash). The portal process carries the marker `--eg-dev-portal`, so it can be
found and stopped on its own.
