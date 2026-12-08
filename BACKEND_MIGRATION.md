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

## 1. Prepare the existing database and launch the API

1. Back up PostgreSQL and record the current migration version. Verify all forward migrations through `20261019000012` are present. The repository contains a historical `*_rollback.sql` beside the forward files with a duplicate version prefix. Treat it as an emergency rollback script and exclude it from replay. Use the project's approved migration workflow to apply only `20261208151431_near_notice_backend.sql`.
2. Rehearse on a sanitized copy of production. Check existing notice categories, areas, phone lengths and contact types, report status/reason/details, and support field lengths against the new constraints. Review any exceptions before cutover. `NOT VALID` preserves historical rows but PostgreSQL still enforces the checks when a row is written, including updates made by the view flush. Schedule the generated geography column and index build for a maintenance window if the rehearsal shows meaningful write blocking.
3. Use Supabase's PgBouncer-compatible transaction pooler URL with verified TLS. Use a dedicated backend login where the project's permissions allow it. It needs membership in `authenticated` for transaction-local RLS and explicit grants for its privileged operations. Those are the public projection, profile/role lookup, auth user directory columns, targeted profile and view/geocode updates, the existing view RPC, audit insertion and the private flush marker. A login running those privileged paths needs an appropriate RLS exemption or direct policies for that login. Keep the pool URL in the server secret store. Start with `DB_POOL_MAX=10` per replica and size the sum below the project connection budget. Drizzle uses unnamed parameterized queries and the API scopes impersonation to a transaction.
4. Host the server in Mumbai or Singapore, choosing the region with the lowest measured latency to the existing database. Use the same Supabase Auth URL the frontend uses. Set the JWKS URL if the default needs an override. For a legacy HS256 project, set `SUPABASE_JWT_SECRET` instead. Keep cross-origin access restricted to actual frontend origins. Configure the exact trusted hop count only behind a network-restricted origin and a proxy that overwrites forwarded client IP headers.
5. Set `REDIS_URL` to the dedicated Upstash Redis TLS TCP endpoint. Provision capacity and connections for ioredis, BullMQ's workers and scheduler. Use persistent Redis with eviction disabled. Keep one Redis namespace per independent API environment because the view flush shares a marker with its Postgres database.
6. Verify health, a sample feed/detail, a legitimate Supabase user token, an invalid token, owner-vs-other writes, author access, and Redis-backed views. Keep `VITE_API_URL` empty during this step. Cloudflare and R2 can be staged independently.

**Rollback** — Stop or roll back the API instance. The additive SQL can stay in place. If an insert policy or constraint causes a production regression, remove the specific new policy or constraint after review. Drain pending view work before removing the private flush marker or disconnecting Redis.

## 2. Enable the feed flag and Cloudflare

1. Set `VITE_API_URL` to the API origin for the Vercel build. Replace `https://api.nearnotice.example` in all four header files with the selected API origin. Add the real R2 public host in place of `https://images.nearnotice.example` if it is used. Static deploy headers cannot interpolate a Vite variable. The legacy Nominatim allowlist entry supports the empty-flag build. Remove it after the legacy paths retire.
2. Configure Cloudflare to honor origin cache headers. Allow caching only for successful unauthenticated `GET /feed` without a Cookie, Authorization, or geographic coordinates. Use the full query string, including filters and cursor. Account for `Origin` in the cache key or ensure the CDN sets a single fixed permitted origin from an allowlist. Bypass other routes, error responses, requests carrying credentials and location-bearing queries. Keep logs for these queries minimized and access controlled.
3. Confirm repeat requests show Cloudflare cache hits for the same public request and isolated responses across filters and origins. Confirm `/notices/:id`, protected paths, `/geocode` and coordinate-filtered feed requests return `no-store`. Expect up to about 45 seconds of normal Redis/CDN staleness. Purge the affected feed cache for urgent moderation.
4. Check search, category tabs, cursor pagination and nearby results. The API uses PostGIS for a 25 km nearby radius (configurable per request). The API-enabled build uses submitted or reverse geocoding through the proxy and uses stored feed area labels. Public Nominatim policy prohibits autocomplete. The flag-enabled build resolves manually entered areas on submission/blur and keeps the existing form design.

**Rollback** — Clear `VITE_API_URL` and roll back to the previous frontend artifact. Disable the Cloudflare feed rule and purge its cached responses. Restore the legacy CSP entry if it was removed.

## 3. Move the remaining browser paths

Switch one feature at a time to the API using the existing Supabase access token. Cover notice creation/edit/delete, public detail and view tracking, reports, support and author pages. Preserve or explicitly replace legacy guest report/support access before switching those forms. Browser bookmarks remain local. Keep the contact-reveal RPC and its email-confirmation/audit rules until its replacement is verified. Port profile, category bootstrap and analytics reads before retiring the corresponding Data API grants.

For images, keep old Supabase URLs readable. With the server-side Supabase Storage key the upload endpoint writes to the existing `notice-images` bucket. Configure R2 credentials, the bucket and public media origin to switch future API uploads. The API returns a WebP URL and a thumbnail URL. Under Redis the thumbnail is eventually available after the worker runs. Track queue failures and clean up unused uploads through a retention policy. Publish jobs emit an internal PostgreSQL notification containing the notice ID. Connect a delivery consumer if a product notification channel is required.

**Rollback** — Switch the affected UI path back to Supabase and keep its required grants until the feature has stabilized. For an image rollback, revert the write adapter and keep both public media origins and stored URLs readable.

## 4. Reduce direct Supabase access to Auth and PostgreSQL

After confirming production traffic no longer uses each browser Data API operation, revoke its anonymous/authenticated grants or RPC execution with a separately reviewed migration. Remove the corresponding frontend CSP exceptions only after traffic confirms those services are retired. Keep existing RLS and verify critical actions as authenticated, as anonymous and as an administrator. Existing media needs its original public URLs or a verified migration with redirects.

**Rollback** — Restore only the previous grants needed by the affected legacy feature, roll back that feature's Vercel build, and retain RLS.

## Owner-only checklist

- [ ] Rehearse, back up and apply the new migration to the existing Supabase Postgres project.
- [ ] Provision the transaction pooler login, Upstash Redis and server hosting in Mumbai or Singapore.
- [ ] Store PgBouncer, Redis, Supabase signing, Storage and R2 credentials in the server secret store.
- [ ] Configure the Cloudflare API DNS/TLS, origin restriction, cache rule, cache key and purge process.
- [ ] Create the R2 bucket, object-scoped credential and public media domain when ready to switch uploads.
- [ ] Configure Vercel CORS/CSP origins and enable the flag only after staging smoke tests. The implementation branch disables Vercel Git deployments.
- [ ] Monitor pool saturation, cache hit rate, p95 latency, Redis memory, queue failures and moderation visibility.
