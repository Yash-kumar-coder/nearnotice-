# NearNotice production audit

Baseline is `main` at `0377a7ac66b00653fde97583d084b8a0387830c8`. This PR adds a staged backend alongside the existing browser paths. No production project or credentials were used for the checks.

## Findings

| Severity | Evidence | Change and residual exposure |
| --- | --- | --- |
| High | `src/pages/CreateNotice.tsx`, `EditNotice.tsx`, `ManageNotices.tsx`, `src/author/authorService.ts` | Browser writes and administrative operations can reach the Data API directly. The Nest API verifies JWT signature, issuer, audience and expiry, loads role from Postgres and applies route/owner scope. Owner transactions and most moderation operations use existing RLS and RPCs. Legacy grants remain needed until the corresponding UI paths migrate. |
| High | `supabase/migrations/20261017000009_create_notice_reports.sql` and `20261019000012_create_support_tickets.sql` | Guest/authenticated insert policies previously accepted caller-supplied authorship and moderation state. The new restrictive policies require the current identity or a guest null ID, initial pending state and no injected ticket admin notes. The API derives authorship from the verified request. Legacy guest writes can still bypass the API rate limits. |
| High | `public/sw.js` before this change | Navigation responses and broad asset matches could enter a persistent cache. Cache v3 uses a static same-origin allowlist, credential-free fetches, response cache-control checks and a static offline shell. It removes old NearNotice caches on activation. |
| Medium | `src/pages/Home.tsx`, `src/utils/geocode.ts` | Browser storage retained precise coordinates, including the reverse-geocode cache. Home and reverse-geocode persistence now round to two decimal places. Location-bearing feed requests use rounded query coordinates and bypass shared caches. The browser can still hold current coordinates in memory for distance rendering. |
| Medium | `public/_headers`, `vercel.json`, `firebase.json`, `public/.htaccess` | The same CSP, HSTS, frame, MIME, referrer, permissions and service-worker cache headers now cover all four targets. The CSP retains the legacy direct geocoder while that path is supported. The configured API and media hosts need their exact production placeholders replaced before cutover. |
| Medium | `src/author/authorService.ts`, `src/author/AuthorUsers.tsx` | Report rows were loaded to collect and count IDs. PostgREST now filters the embedded relation server-side, caps displayed reports at 20 per notice and counts reported notices without transferring rows. The category and user inspection lists are capped at 100. API lists use bounded pages and stable ordering. |
| Medium | `src/pages/Home.tsx`, `src/utils/geocode.ts`, existing feed indexes | Missing coordinates could initiate repeated third-party searches and the client sorted the loaded subset. The flagged feed uses indexed PostGIS radius filtering, existing area labels and cursor pagination. The proxy coalesces in-flight lookups and enforces a global Redis-backed upstream interval. Legacy coordinate backfill in the browser remains available with the flag off. |
| Medium | `supabase/migrations/20261016000008_fix_pg_catalog_coalesce.sql` | The view RPC used integer addition before saturation and remained directly callable. The migration fixes the overflow, and the API authenticates and throttles views. Redis groups counts for a 15-second BullMQ flush, with a commit marker so a replay after a successful database commit applies the batch once. Direct legacy RPC access remains until detail/view cutover. |
| Medium | `supabase/migrations/20261016000004_secure_notice_contact.sql` and the public projection | The existing view grants public access to rounded coordinates and poster identity. Nest explicitly selects only its public fields and omits both contact columns. User-authored free text can still contain contact information. The audited contact RPC remains the path for separate authorized phone reveal. |
| Medium | `src/services/supportService.ts` | The legacy submission fallback can retain ticket text and personal information in browser localStorage when the Data API fails. The API writes directly to PostgreSQL and reports failures. Removing the browser fallback belongs to support UI cutover. |
| Medium | `supabase/migrations/20261017000010_author_control_and_categories_rollback.sql` | The historical rollback script shares a version with a forward migration. Local bootstrap excludes rollback files. Use the currently recorded migration history and apply only the new forward file during production cutover. |
| Low | `src/utils/geocode.js`, `src/utils/distance.js`, `src/App.tsx` | There were shadowed JS copies next to TS files. Import search and build/test checks supported removing those two. The distinct date/image utilities remain. Author routes already used `React.lazy` and retain their own chunks. |
| Low | Root `package-lock.json`, `vite.config.ts` | Baseline `npm ci` failed on missing optional peers, and baseline frontend tests expected a configured Supabase client. The lockfile is synchronized and Vite tests supply dummy values. Production builds still use their real run-time build inputs. |

## Design and verification

Drizzle uses parameterized SQL over the existing schema. That keeps the public view, PostGIS expressions, existing Supabase RPCs and transaction-local role operations explicit, with no schema introspection or generated client. The database migration adds a generated geography point, partial feed and owner indexes, and constraints without rewriting migration history. Compose bootstrapped PostgreSQL 17.11 with PostGIS 3.5.7, and the new migration ran a second time successfully.

| Gate | Result |
| --- | --- |
| Root `npm run typecheck` | Passed |
| Root `npm test` | Passed with 187 tests across 34 files |
| Root `npm run build` | Passed with the flag empty and with an API URL |
| Server `npm run build` | Passed |
| Server `npm test` | Four standalone HTTP checks passed, with the database-backed test skipped by design when no test database is supplied |
| Server `npm test` against local PostGIS | All five passed with Redis absent, including direct view RPC fallback |
| Server `npm test` against local PostGIS and Redis | All five passed, including the successful scheduled view flush |
| `docker compose config --quiet` | Passed |
| Docker image and runtime smoke | Built with the cloud CA mounted as a temporary BuildKit secret. As a non-root user, the production container returned 200 on `/health` and 404 on `/docs`. |

The integration run covered stable microsecond cursors, anonymous public projection without contact fields, filtering by area and PostGIS, JWT and role rejection, owner-only mutation, report attribution, moderation, user and category lists, support ingestion and view persistence. Cloudflare, Upstash, R2, and the live Supabase project are owner smoke tests. Queued notifications publish an internal Postgres event. No external delivery service is configured.

### Bundle size

Vite-reported kB (decimal), summed across emitted JavaScript chunks for the total. Individual gzip sizes are summed.

| JavaScript | Before raw / gzip | After, flag off | After, flag on |
| --- | ---: | ---: | ---: |
| Total chunks | 814.78 / 254.13 | 815.63 / 254.52 | 815.66 / 254.46 |
| Main entry | 274.40 / 87.34 | 274.40 / 87.34 | 274.40 / 87.35 |
| Home | 16.49 / 5.68 | 16.87 / 5.82 | 16.87 / 5.81 |
| Author service | 4.02 / 1.46 | 3.70 / 1.35 | 3.70 / 1.35 |

## Capacity

10,000 requests per day is a modest target, and 100,000 per day (one lakh) is plausible with appropriately sized infrastructure and a high public-feed cache hit ratio. These figures are planning estimates. Cloudflare serves cached public-feed bursts at the edge, and Redis can serve an origin cache hit without a Postgres feed query. Geographic, authenticated and unique search traffic can lower the hit ratio. Dynamic view traffic still pays for auth and Redis writes even when counts are flushed in bulk.

Sustained uncached writes at 1,000 requests per second need a larger database instance and measured connection, IOPS and WAL headroom. PgBouncer and caching do not add database write capacity. Public Nominatim has a separate upstream rate ceiling, and sustained geocoding demand would require an approved provider or hosted instance.
