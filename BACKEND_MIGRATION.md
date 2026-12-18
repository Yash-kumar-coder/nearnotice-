# NearNotice backend cutover

The API is a NestJS modular monolith using the existing Supabase PostgreSQL schema. Supabase remains the identity provider. The React frontend stays on Vercel. All infrastructure changes below are owner steps.

## Local development

Run `docker compose up --build` from the repository root. The API listens at `http://localhost:3000` with `/health` and `/docs`. PostgreSQL with PostGIS and Redis are bound to loopback. The Compose database uses a small Auth and Storage SQL fixture and applies the existing forward migrations. The fixture covers the schema and its RLS policies. Supabase still issues real sessions and serves existing images. For realistic authentication and storage testing, point a separately started API at an authorized test Supabase project.

To run the server directly, copy `server/.env.example` to `server/.env`, then run `npm ci`, `npm run build`, and `npm start` inside `server/`. Start only `postgres` and optionally `redis` from Compose for this mode. With `REDIS_URL` empty, throttling uses process memory and background work runs inline. The existing view-count RPC handles view increments immediately.

```sh
# From server/. Use the local Compose database.
TEST_DATABASE_URL=postgresql://postgres:local-nearnotice@127.0.0.1:5432/nearnotice npm test

# Same integration suite with real Redis in a disposable local logical database.
TEST_DATABASE_URL=postgresql://postgres:local-nearnotice@127.0.0.1:5432/nearnotice \
TEST_REDIS_URL=redis://127.0.0.1:6379/14 npm test
```

## Local capacity rehearsal

Use a fresh Compose project with loopback ports free. Run tests before seeding. With Node 24, Docker Compose and k6 1.3 installed, from the root:

```sh
npm ci && npm --prefix server ci
docker compose up -d --wait postgres redis
TEST_DATABASE_URL=postgresql://postgres:local-nearnotice@127.0.0.1:5432/nearnotice TEST_REDIS_URL=redis://127.0.0.1:6379/14 npm --prefix server test
docker compose exec -T postgres psql -U postgres -d nearnotice -v ON_ERROR_STOP=1 < server/local/seed.sql
NODE_ENV=production TRUST_PROXY_HOPS=1 DATABASE_URL=postgresql://postgres:local-nearnotice@127.0.0.1:5432/nearnotice REDIS_URL=redis://127.0.0.1:6379/4 SUPABASE_URL=http://127.0.0.1:54321 node -e "require('./server/dist/src/main').createApp().then(app=>app.listen(3000,'127.0.0.1'))"
# Second shell
curl -f http://127.0.0.1:3000/ready
k6 run -e SPIKE=1 server/local/load.js
k6 run server/local/load.js
k6 run -e SPIKE=1 server/local/load.js
curl -f http://127.0.0.1:3000/ready
docker compose exec -T postgres psql -U postgres -d nearnotice -c 'select sum(views_count) from notices'
```

Allow 15–30 seconds for counts to settle. Never expose this proxy simulation. Each iteration sends one request, cycling 60% feed, 20% search, 15% detail and 5% anonymous view POSTs. The 4,093 simulated IPs still hit the real limits. One hot feed, one search and 100 detail IDs favor cache hits. No CDN, WAN, TLS, login, upload, personalized geo query or notice creation is measured. Repeat with real traffic diversity, a separate generator, quota monitoring and a sustained soak before accepting a server.

## Future rollout checklist

1. Rehearse against a sanitized copy. Back up and check migration history. PostGIS through 20261208151431 is already reported applied. Never replay historical rollback files. Hold 20261218000001 until step 6. Check that the backend login can assume authenticated for transaction-local RLS, read public projections, profiles, roles and required auth directory columns, insert reports/tickets and audit events, return ticket IDs, update profiles, views and geocodes, and use nn_private.view_flush. Grant privileged access only to this server login with appropriate RLS policies. Confirm both browser roles lack direct submission rights after migration.
2. Use one small Singapore Linux host with Docker and a TLS reverse proxy. Keep secrets in a mode 600 file /etc/nearnotice.env. Set NODE_ENV=production, PORT=3000, ENABLE_DOCS=false, DATABASE_URL (Supabase transaction pooler with verified TLS), DB_POOL_MAX=10, SUPABASE_URL, CORS_ORIGINS (single frontend origin), TRUST_PROXY_HOPS=1, NOMINATIM_USER_AGENT (real contact) and REDIS_URL. Asymmetric JWTs use the default JWKS or SUPABASE_JWKS_URL. Only legacy HS256 needs SUPABASE_JWT_SECRET. Optional API uploads require SUPABASE_STORAGE_KEY or all of R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET and R2_PUBLIC_URL. Browser uploads still use Supabase.
3. For the Upstash free-tier trial choose a dedicated nearby Redis database, persistence on, eviction off. Copy its TCP rediss URL, never REST. Verify BullMQ scheduler, blocking commands, Lua, TLS, connection limits and pending view recovery on staging. Stop if unsupported. Production requires shared Redis. Even idle BullMQ polls consume commands. Each origin request uses at least one limiter command, with cache reads and writes additional. At 50 views/s alone, 4.32 million views/day each need two limiter calls and a buffer increment. Free quotas and ₹500/month cannot be assumed to sustain peak traffic. Check current limits and alerts first. If insufficient, re-evaluate local persistent noeviction Redis on the same host with backups and memory limits or budget separately before launch.
4. From the reviewed commit run the following on that future host. Keep the previous image tag. For upgrades start a second container on 127.0.0.1:3001 and switch proxy upstream only when ready.

```sh
docker build -t nearnotice:$(git rev-parse --short HEAD) server
docker run -d --name nearnotice --restart unless-stopped --env-file /etc/nearnotice.env -p 127.0.0.1:3000:3000 nearnotice:$(git rev-parse --short HEAD)
curl -fsS http://127.0.0.1:3000/health
curl -fsS http://127.0.0.1:3000/ready
curl -fsS 'http://127.0.0.1:3000/feed?limit=1'
```

5. Restrict origin HTTPS to Cloudflare IP ranges, use Full (strict), and overwrite X-Forwarded-For with CF-Connecting-IP at the trusted reverse proxy. Restrict probes to internal monitors. Cache Rules on the API host should bypass by default. Make only anonymous GET /feed without lat or lng and GET /notices/{uuid} eligible, with no Cookie or Authorization, no other subpaths, full query string in key and one allowed frontend origin. Respect origin Cache-Control including no-store and error responses. Never force an edge TTL. Redis lasts 15s, edge s-maxage 20s plus 10s stale revalidation. Allow up to 45s staleness and purge Redis keys and edge entries for urgent removals. Check repeat HIT, personalized BYPASS, CORS and no cached errors. Keep docs disabled. Monitor /health for process life and /ready for DB and Redis. Collect Pino status, responseTime, request ID and error events, worker failures, queue lag and Redis quota. Alert on 5xx, 429 spikes, stale view batches, readiness failures and p95/error budget breaches.
6. Keep VITE_API_URL empty until staging passes. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (or VITE_SUPABASE_PUBLISHABLE_KEY), VITE_CAPTCHA_SITE_KEY for Turnstile and optional VITE_IMAGE_ORIGIN for R2. Register frontend domains, configure the secret in Supabase Auth, and enable provider enforcement only once the challenge build is available. Verify sign-in, signup, reset, resend and author login. For cutover set VITE_API_URL to the HTTPS API origin and run npm run build. Use dist/_headers or dist/.htaccess directly. For Vercel use the generated vercel.json.local as --local-config with prebuilt deployment, or firebase.json.local via --config for Firebase. Check deployed CSP before shifting traffic. Verify feed/search/detail, private draft access, guest rejection, authenticated report and ticket submission, view flush and limits. Then apply just 20261218000001_api_submissions.sql via the approved SQL runner. Repeat the checks including direct denial. Old clients will lose those writes. Account for cached PWA clients.
7. Roll back the proxy to the previous compatible API and frontend together, bypass and purge the edge cache, drain BullMQ before shutdown and retain Redis. Before revocation, clearing VITE_API_URL restores the legacy path. After revocation keep the API flag for submissions or accept unavailable reports, tickets and counts. Never reopen anonymous grants automatically. Retain Turnstile support while Supabase requires it. For HA share Redis and the same primary flush marker, split the pool budget, and route only lag-tolerant public selects to a replica later.

## Scope

Public feed, detail, geocode, rate-limited views, signed-in reports and support use the flag. Help reports create one support ticket. The detail form creates a moderation report. Other owner, contact, admin and storage flows keep Supabase RLS. The staged API notice routes still enqueue geocoding and PostgreSQL notifications and the image route queues a thumbnail. Browser writes do not trigger API jobs. A PostgreSQL notification is only a signal for listeners, with no durable delivery guarantee.

## Local results, 18 December 2026

Node 24.22.3, k6 1.3.0, local PostGIS 17 and Redis 7.4, 1,000 seeded notices. The generator and API shared a two-CPU quota. Times are p95 milliseconds. Dropped arrivals never became HTTP requests.

| Run | Requests | req/s | Feed | Search | Detail | View | HTTP failures | Drops |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold 5s at 3k | 14,059 | 2,809.76 | 111.87 | 113.07 | 142.91 | 136.28 | 0 | 944 |
| 30s at 1k | 30,001 | 999.95 | 2.67 | 2.42 | 2.98 | 2.93 | 0 | 0 |
| Warm 5s at 3k | 15,001 | 2,999.08 | 18.34 | 17.01 | 21.10 | 23.33 | 0 | 0 |

The cold run exhausted 400 VUs with requests taking up to 1s. It failed the feed and drop thresholds. Readiness passed after both spikes. Cold startup, cache misses and shared CPU are confounded. Before coalescing identical reads, a cold spike dropped 4,456 and timed out 128 requests. A spike overlapping typechecking dropped 4,690. Earlier runs with 160 preallocated VUs dropped 73 at steady load and 16 at spike load. Prewarm the public paths before sending traffic. Retest cold starts separately. These short tests establish local behavior only.

Lint uses ESLint bulk suppressions for 153 existing findings by file and rule. Run npm run lint -- --no-suppressions to inspect the debt and prune suppressions as fixes land.
