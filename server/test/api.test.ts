import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import type { Infra } from '../src/infra.js';

const database = process.env.TEST_DATABASE_URL;
const redis = process.env.TEST_REDIS_URL;
const secret = 'server-test-only-signing-secret-123456789';
const issuer = 'https://auth.test.invalid/auth/v1';
const owner = randomUUID();
const other = randomUUID();
const stamp = '2026-01-01T12:00:00.010001Z';
const area = `Fixture ${owner}`;
const config = {
  NODE_ENV: 'test',
  DATABASE_URL: database ?? 'postgresql://example:example@127.0.0.1:1/example',
  REDIS_URL: redis ?? '',
  SUPABASE_URL: 'https://auth.test.invalid',
  SUPABASE_JWT_SECRET: secret,
  CORS_ORIGINS: 'https://frontend.test.invalid',
};
let app: NestExpressApplication;
let infra: Infra;
let base: string;
let adminToken: string;
let ownerToken: string;
let noticeId: string;

async function jwt(id: string, signingKey = secret, audience = 'authenticated') {
  return new SignJWT({ role: 'authenticated', user_metadata: { role: 'super_admin' } })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(id).setAudience(audience).setIssuer(issuer)
    .setIssuedAt().setExpirationTime('5m').sign(new TextEncoder().encode(signingKey));
}

function send(path: string, options: { method?: string; token?: string; body?: unknown; origin?: string } = {}) {
  const headers = new Headers();
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.origin) headers.set('Origin', options.origin);
  if (options.body) headers.set('Content-Type', 'application/json');
  return fetch(base + path, {
    headers, method: options.method, body: options.body ? JSON.stringify(options.body) : undefined,
  });
}

before(async () => {
  Object.assign(process.env, config);
  const { createApp } = await import('../src/main.js');
  const { Infra } = await import('../src/infra.js');
  app = await createApp();
  infra = app.get(Infra);
  if (database) {
    for (const id of [owner, other]) {
      await infra.pool.query('insert into auth.users(id,email,email_confirmed_at) values($1,$2,now())', [id, `${id}@test.invalid`]);
    }
    await infra.pool.query("insert into public.admin_roles(user_id,role) values($1,'super_admin')", [other]);
  }
  [ownerToken, adminToken] = await Promise.all([jwt(owner), jwt(other)]);
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
});

after(async () => {
  try {
    if (database && infra) {
      await infra.pool.query('delete from public.support_tickets where user_id in ($1, $2)', [owner, other]);
      await infra.pool.query('delete from public.admin_audit_log where actor_id in ($1,$2)', [owner, other]);
      await infra.pool.query('delete from public.admin_roles where user_id = $1', [other]);
      await infra.pool.query('delete from auth.users where id in ($1,$2)', [owner, other]);
    }
  } finally {
    await app?.close();
  }
});

test('health, docs, security headers, CORS and default no-store', async () => {
  const response = await send('/health', { origin: 'https://frontend.test.invalid' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://frontend.test.invalid');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(await response.json(), { status: 'ok' });
  const blocked = await send('/docs-json', { origin: 'https://untrusted.invalid' });
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  assert.ok((await blocked.json()).paths['/feed']);
});

test('rejects invalid feeds and UUIDs before querying', async () => {
  for (const path of ['/feed?limit=101', '/feed?lat=30', '/feed?lat=91&lng=1', '/feed?offset=10001',
    '/feed?createdAt=2026-01-01T00%3A00%3A00Z', '/feed?unknown=1', '/notices/wrong']) {
    const response = await send(path);
    assert.equal(response.status, 400, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('rejects missing tokens, invalid signatures and wrong audiences', async () => {
  for (const token of [undefined, await jwt(owner, 'wrong-server-test-key'), await jwt(owner, secret, 'other')]) {
    const response = await send('/reports', { method: 'POST', token, body: {} });
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
});

test('strict limits throttle repeated authentication-adjacent requests', async () => {
  for (let i = 0; i < 8; i++) {
    assert.equal((await send('/geocode')).status, 400);
  }
  assert.equal((await send('/geocode')).status, 429);
});

test('Postgres-backed feed, ownership, views, moderation and RLS', { skip: !database }, async () => {
  const create = await send('/notices', { method: 'POST', token: ownerToken, body: {
    title: 'Local notice', category: 'Events', area_label: area,
    latitude: 19.073, longitude: 72.877, contact_number: '5550001234', contact_type: 'call',
    images: ['https://images.test.invalid/fixture.webp'],
  } });
  const entity = await create.json();
  assert.equal(create.status, 201, JSON.stringify(entity));
  noticeId = entity.id;
  const earlier = randomUUID();
  await infra.pool.query('update public.notices set expires_at = now() + interval \'1 day\' where id = $1', [noticeId]);
  await infra.pool.query(`insert into public.notices(id,owner_id,title,area_label,category,latitude,longitude,created_at)
    values ($1,$2,'Earlier fixture',$4,'Events',19.073,72.877,$3)`, [earlier, owner, stamp, area]);
  const draft = (await infra.pool.query(`insert into public.notices(owner_id,title,area_label,category,status)
    values ($1,'Draft fixture',$2,'Events','draft') returning id`, [owner, area])).rows[0].id;
  assert.equal((await send(`/notices/${draft}`)).status, 404);

  const feed = await send('/feed?' + new URLSearchParams({ area: area.toLowerCase(), limit: '1' }));
  assert.equal(feed.status, 200);
  assert.match(feed.headers.get('cache-control') ?? '', /^public/);
  const { data, nextCursor } = await feed.json();
  assert.equal(data[0].id, noticeId);
  assert.equal(data[0].area_label, area);
  assert.equal(data[0].contact_number, undefined);
  assert.equal(data[0].contact_type, undefined);
  assert.deepEqual(data[0].images, ['https://images.test.invalid/fixture.webp']);
  const sameFeed = await send('/feed?' + new URLSearchParams({ area: area.toLowerCase(), limit: '1' }));
  assert.deepEqual(await sameFeed.json(), { data, nextCursor });
  const authFeed = await send('/feed?limit=1', { token: ownerToken });
  assert.equal(authFeed.headers.get('cache-control'), 'no-store');
  const next = await send('/feed?' + new URLSearchParams({ ...nextCursor, area, limit: '1' }));
  assert.equal((await next.json()).data[0].created_at, stamp);
  const personal = await send('/feed?lat=19.073&lng=72.877&radius=100');
  assert.equal(personal.status, 200);
  assert.equal(personal.headers.get('cache-control'), 'no-store');
  assert.ok((await personal.json()).data.some((x: { id: string; distance_km: number }) => x.id === noticeId && x.distance_km < 0.1));

  const detail = await send(`/notices/${noticeId}`);
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).contact_number, undefined);
  assert.equal((await send(`/notices/${noticeId}`, { method: 'PATCH', token: adminToken, body: { title: 'Other owner' } })).status, 404);
  assert.equal((await send(`/notices/${noticeId}`, { method: 'PATCH', token: ownerToken, body: { title: 'Own edit' } })).status, 200);
  assert.equal((await send('/author/notices', { token: ownerToken })).status, 403);
  assert.equal((await send('/author/notices?limit=1', { token: adminToken })).status, 200);
  assert.equal((await send('/author/users?limit=1', { token: adminToken })).status, 200);
  assert.equal((await send('/author/categories?limit=1', { token: adminToken })).status, 200);
  const ticket = await send('/support/tickets', { method: 'POST', token: ownerToken, body: { type: 'general', message: 'A question' } });
  assert.equal(ticket.status, 201);
  assert.equal((await infra.pool.query('select user_id from public.support_tickets where id=$1', [(await ticket.json()).id])).rows[0].user_id, owner);
  assert.equal((await send(`/author/users/${owner}`, { method: 'PATCH', token: adminToken, body: { display_name: 'Moderated user' } })).status, 204);
  assert.equal((await send('/reports', { method: 'POST', token: ownerToken, body: { notice_id: noticeId, reason: 'Spam' } })).status, 201);
  const reports = await send('/author/reports?limit=1', { token: adminToken });
  assert.equal(reports.status, 200);
  const [report] = await reports.json();
  assert.equal(report.reporter_id, owner);
  assert.equal((await send(`/author/reports/${report.id}`, { method: 'PATCH', token: adminToken, body: { status: 'resolved' } })).status, 204);
  await assert.rejects(infra.asUser(owner, (tx) => tx.execute(
    sql`insert into public.notice_reports(notice_id,reporter_id,reason)
      values (${noticeId}, ${other}, 'forged identity')`,
  )));
  assert.equal((await send(`/notices/${noticeId}/view`, { method: 'POST' })).status, 202);
  const deadline = Date.now() + (redis ? 20000 : 100);
  for (;;) {
    const value = (await infra.pool.query('select views_count from public.notices where id=$1', [noticeId])).rows[0].views_count;
    if (value === 1) break;
    assert.ok(Date.now() < deadline, 'view count was not flushed');
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal((await send(`/notices/${noticeId}`, { method: 'DELETE', token: ownerToken })).status, 204);
});

test('readiness checks dependencies and never caches', async () => {
  const response = await send('/ready');
  assert.equal(response.status, database ? 200 : 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('browser roles cannot bypass submission limits', { skip: !database }, async () => {
  for (const role of ['anon', 'authenticated']) {
    const { rows } = await infra.pool.query(`select
      has_table_privilege($1, 'public.notice_reports', 'insert') as report,
      has_table_privilege($1, 'public.support_tickets', 'insert') as ticket,
      has_function_privilege($1, 'public.increment_notice_views(uuid)', 'execute') as views`, [role]);
    assert.deepEqual(rows[0], { report: false, ticket: false, views: false });
  }
});

test('normalized geocoding hits Redis across instances', { skip: !redis }, async (t) => {
  const { Geocoding } = await import('../src/jobs.js');
  const place = { lat: '10', lon: '11', display_name: area };
  const provider = t.mock.method(globalThis, 'fetch', async () => Response.json([place]));
  assert.deepEqual(await new Geocoding(infra).lookup({ q: area }), place);
  assert.deepEqual(await new Geocoding(infra).lookup({ q: area.toUpperCase() }), place);
  assert.equal(provider.mock.callCount(), 1);
});

test('R2 transport receives resized WebP and thumbnail', async (t) => {
  const { NoticeImages } = await import('../src/jobs.js');
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const sharp = (await import('sharp')).default;
  const objects = new Map<string, Buffer>();
  t.mock.method(S3Client.prototype, 'send', async (command: { input: { Key: string } }) => {
    const key = command.input.Key;
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.ContentType, 'image/webp');
      objects.set(key, command.input.Body as Buffer);
      return {};
    }
    return { Body: { transformToByteArray: () => objects.get(key) } };
  });
  const settings = { R2_ACCOUNT_ID: 'a'.repeat(32), R2_PUBLIC_URL: 'https://images.test.invalid',
    R2_ACCESS_KEY_ID: 'test', R2_SECRET_ACCESS_KEY: 'test', R2_BUCKET: 'test' };
  const images = new NoticeImages({ config: { get: (key: keyof typeof settings) => settings[key] } } as unknown as Infra);
  const image = await sharp({ create: { width: 1800, height: 900, channels: 3, background: 'red' } }).png().toBuffer();
  const { key } = await images.upload(owner, image);
  await images.thumbnail(key);
  for (const [suffix, width] of [['.webp', 1600], ['-thumb.webp', 320]] as const) {
    const metadata = await sharp(objects.get(key + suffix)).metadata();
    assert.equal(metadata.format, 'webp');
    assert.equal(metadata.width, width);
  }
});
