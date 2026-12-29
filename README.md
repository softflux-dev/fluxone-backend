# FluxOne Inventory API

Express + PostgreSQL (**raw SQL** via `pg`). ESM (`"type": "module"`).

## Quick start

```bash
cd server
npm install
# Copy .env.example → .env and fill values (never commit .env)
npm run migrate
npm run seed
npm run dev
```

| Script | Command |
|--------|---------|
| Dev server | `npm run dev` |
| Production start | `npm run start` |
| Schema (prod path) | `npm run migrate` → `database/migrate.js` |
| Demo data | `npm run seed` → `database/seeds/dummy_data.sql` only |

Health check: `GET /api/health` → `{ success, data, error }`.

Boot also runs migrations after a successful DB connection (`index.js`).

## Docs (start here)

| Doc | Purpose |
|-----|---------|
| [docs/HANDOVER.md](./docs/HANDOVER.md) | Junior day-one: stack, auth sessions, logging, out-of-scope rules |
| [docs/MODULE_MAP.md](./docs/MODULE_MAP.md) | HTTP prefix → real folder → entry routes |
| [docs/SYNC_FLOW.md](./docs/SYNC_FLOW.md) | POS sync: push / bootstrap / delta + file roles |
| [docs/decisions/rules.md](./docs/decisions/rules.md) | Billing rules and decisions (plan changes, money, over-limit, tiers, Flows 1 to 7) |

Coming later in handover: `database/SCHEMA.md`, learning dump `database/fluxone.sql` (not wired into seed; prod schema stays migrations).

## API mounts

`/api/auth` · `/api/inventory` · `/api/branch` · `/api/sync` · `/api/admin` · `/api/notifications`

See `src/app.js` and `docs/MODULE_MAP.md`.

## Account creation disposable domains

Add bare domains to `src/config/blocked-domains.json`, a JSON array such as
`["acebote.com", "new-disposable.example"]`. Save a validated copy with an atomic
rename in the same directory. The next email validation reloads the file. Entries
are normalized to lowercase, and each entry also blocks its subdomains. The
installed list and existing environment entries are always checked. An unreadable
file or invalid entry keeps the last valid custom list in memory.

On a VPS, keep the live JSON outside the web root and release directories, for
example at `/etc/fluxone/blocked-domains.json`. Use the repository copy only to
initialize a new installation. Make the persistent file writable only by
deployment administrators and readable by the backend service account, for
example with an administrator-owned file and service-group read access. Before
activating each release, link its `src/config/blocked-domains.json` to that
persistent file. Preserve the persistent file in release rollbacks and backups.
Do not publish the file as a static asset or overwrite it during deployment.
