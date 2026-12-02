# RESQGRID — Community Response Network (v2)

A student prototype for emergency **reporting, community verification, resource matching and coordinator-approved allocation**.
It is **not** an official emergency service and never dispatches anyone. In India call **112**.

## What changed in v2
| Area | Before | Now |
|---|---|---|
| Auth | any e-mail + 4-char password | Real registration/login, bcrypt hashes, signed JWT, Public / Provider / Coordinator roles, role-checked APIs, provider ownership checks |
| Allocation | simulated in browser `localStorage` | Database-backed: incident → assessment → recommendation → coordinator approval → provider accepts → progress → citizen sees status |
| Inventory | `localStorage` | Shared in PostgreSQL with timestamps, **reservation**, automatic quantity adjustment, availability confirmation, audit log, double-allocation prevention |
| Priority | single opaque number | Transparent factors, confidence indicator, missing-information warnings, human review, automatic reassessment |
| New | – | AI-assisted report understanding, community verification (+photos), ranked matching with unmet-needs, intelligence map (heatmap, clusters, facilities, road ETAs), in-app notifications, installable offline-capable PWA |

## Quick start
```bash
npm install
cp .env.example .env            # then edit .env (see below)
docker compose up -d db         # PostgreSQL + PostGIS
npm run db:init                 # creates / migrates tables (safe to re-run on an existing DB)
npm run db:seed                 # optional demo accounts and providers
npm run dev                     # API :4000 and web :5173
```
Required `.env` values:
* `JWT_SECRET` – at least 32 random characters: `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`
* `COORDINATOR_INVITE_CODE` – lets someone register as a coordinator. Leave empty to disable (use `db:seed` instead).
* Optional: `GEMINI_API_KEY` (AI suggestions; otherwise a keyword fallback is used), `OSRM_URL`, `DISABLE_ROUTING=1`.

Demo accounts from `npm run db:seed` (password `Resqgrid-demo-1` unless `SEED_PASSWORD` is set): `coordinator@resqgrid.test`, `citizen@resqgrid.test`, `citizen2@resqgrid.test`, `hospital@resqgrid.test`, `shelter@resqgrid.test`, `rescue@resqgrid.test`. **Delete them before any real use.**

## Testing
```bash
npm test                 # unit tests: JWT, scoring, confidence, analysis, clustering, matching (no database needed)
npm run test:smoke       # end-to-end against the RUNNING api + database (needs COORDINATOR_INVITE_CODE)
```
The smoke test registers throw-away users and checks: auth and roles, ownership, idempotent offline sync, community verification,
review, recommendation, reservation, **double-allocation refusal**, provider workflow, release on completion/close, notifications.

## The workflow
1. **Citizen reports** (works offline) → stored as *Unverified*, estimated resource needs created.
2. **Assessment**: priority (Critical/High/Moderate/Low) from transparent factors, a separate confidence score, and “information requiring verification”.
3. **Community verification**: other users confirm, give an independent observation, say the location is wrong, add updates/photos. New information re-queues the report for review and triggers reassessment.
4. **Coordinator review** (always required): verify / keep under review / reject, override priority, confirm people affected, edit needs.
5. **Recommendation**: ranked providers per need (suitability, distance—road route via OSRM with labelled fallback—real availability, verification, inventory freshness, capacity, existing load). Shortages are shown as **unmet needs**. Nothing is reserved yet.
6. **Approval** (coordinator): units are **reserved atomically** (row lock + re-check) so another incident cannot receive them. The provider is notified.
7. **Provider** accepts or declines (with a reason) → En route → Arrived → Completed. Declined/cancelled/completed requests release their units.
8. **Citizen** sees every step in *My Reports*, plus notifications.

Priority scores are experimental heuristics. They order the queue; **they never allocate anything**.

## Roles
| | Public | Provider | Coordinator |
|---|---|---|---|
| Report, confirm others, add photos | ✓ | ✓ | ✓ |
| See incidents / map / directory | ✓ | ✓ | ✓ |
| Edit own inventory, accept/decline own requests | – | ✓ (own only) | – |
| Review, recommend, approve, verify providers, announce | – | – | ✓ |

## API (all under `/api`, `Authorization: Bearer <token>` except health and auth)
`POST /auth/register|login`, `GET /auth/me`, `POST /auth/change-password|logout-all` ·
`GET/POST /incidents`, `POST /incidents/analyze`, `GET /incidents/:id`, `POST /incidents/:id/observations|evidence|review|reassess|recommend`, `PUT /incidents/:id/needs`, `PATCH /incidents/:id/status`, `GET /clusters`, `GET /my/reports` ·
`GET /allocations`, `POST /allocations/:id/approve|status` ·
`GET /providers`, `PATCH /providers/:id/verify`, `GET/PUT /provider/me`, `POST /provider/resources`, `PUT /provider/resources/:id`, `POST /provider/resources/:id/confirm` ·
`GET /notifications`, `POST /notifications/read`, `GET/POST /announcements` ·
`GET /overview`, `GET /live/weather|facilities|route`.

## Offline / PWA
The service worker caches the app shell, so after one visit the app opens offline and can be installed (“Install app”). Reports written offline are kept on the device,
shown as **“Waiting to synchronize — responders have not received it”**, and sent automatically when the connection returns. Each report carries a client-generated key,
so retries never create duplicates. To try the PWA locally use a production build: `npm run build -w apps/web && npm run preview -w apps/web` (service workers are off in `npm run dev`).

## Honest limitations
* Priority, confidence and matching are explainable heuristics, not validated triage models.
* Provider stock is self-reported; OpenStreetMap facilities are mapped locations only (not confirmed open or with capacity).
* The public OSRM server and Open-Meteo are used without SLA; the app falls back and labels estimates.
* Photos are stored in PostgreSQL (≤ 1.5 MB each, max 8 per incident) and shown only to coordinators, the reporter and the uploader.
* Login tokens live in `localStorage` (8 h). For production prefer httpOnly cookies, HTTPS, e-mail verification, password reset and an audit of the rate limits.
* No push/e-mail/SMS; notifications are in-app and poll every ~25 s.
