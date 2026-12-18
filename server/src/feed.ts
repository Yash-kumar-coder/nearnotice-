import { Controller, Get, Module, NotFoundException, Param, Query, Res } from '@nestjs/common';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import type { Response } from 'express';
import { z } from 'zod';
import { cacheRead, cacheWrite, Validate } from './http.js';
import { Infra } from './infra.js';

export const idSchema = z.uuid();
export const coordinates = {
  lat: z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().min(-90).max(90)),
  lng: z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().min(-180).max(180)),
};
const integer = (lo: number, hi: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(lo).max(hi));
export const pagination = z.object({ limit: integer(1, 100).default(25), offset: integer(0, 10000).default(0) });
const queryText = z.string().trim().min(1).max(160);
const cursor = z.object({ createdAt: z.iso.datetime({ offset: true }), id: idSchema });
export const feedQuery = pagination.extend({
  category: queryText.optional(), area: queryText.optional(), q: queryText.optional(),
  lat: coordinates.lat.optional(), lng: coordinates.lng.optional(),
  radius: integer(100, 100000).default(25000),
  createdAt: cursor.shape.createdAt.optional(), id: idSchema.optional(),
}).strict().refine((q) => (q.lat === undefined) === (q.lng === undefined), 'Supply both lat and lng')
  .refine((q) => (q.createdAt === undefined) === (q.id === undefined) && (!q.id || !q.offset), 'Supply both cursor fields or use offset');

const publicColumns = sql`
  v.id, v.owner_id, v.title, v.body, v.category, v.image_path, v.images, v.area_label,
  v.price::double precision as price, v.views_count, v.latitude::double precision as latitude,
  v.longitude::double precision as longitude, to_char(v.created_at at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at, v.expires_at, v.author_name
`;
const literal = (s: string) => s.replace(/[\\%_]/g, '\\$&');
const contains = (s: string) => `%${literal(s)}%`;

@ApiTags('feed')
@Controller()
export class FeedController {
  constructor(private readonly infra: Infra) {}

  @Get('feed')
  @ApiOperation({ summary: 'Browse published notices, newest first' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiQuery({ name: 'createdAt', required: false })
  @ApiQuery({ name: 'id', required: false })
  @ApiQuery({ name: 'category', required: false })
  @ApiQuery({ name: 'area', required: false })
  @ApiQuery({ name: 'q', required: false })
  @ApiQuery({ name: 'lat', required: false, type: Number })
  @ApiQuery({ name: 'lng', required: false, type: Number })
  @ApiQuery({ name: 'radius', required: false, type: Number })
  async feed(@Query(new Validate(feedQuery)) q: z.output<typeof feedQuery>, @Res({ passthrough: true }) res: Response) {
    const shared = q.lat === undefined && !res.req.get('authorization') && !res.req.get('cookie');
    const key = 'nn:feed:v1:' + createHash('sha256').update(JSON.stringify(q)).digest('hex');
    return this.read(shared, key, res, () => this.queryFeed(q));
  }

  // Only coalesce concurrent misses on this replica. Redis owns the cached data.
  private readonly pending = new Map<string, Promise<unknown>>();

  private async read(shared: boolean, key: string, res: Response, load: () => Promise<unknown>) {
    if (!shared) return load();
    res.set('Cache-Control', 'public, s-maxage=20, stale-while-revalidate=10');
    const existing = this.pending.get(key);
    if (existing) return existing;
    const task = (async () => {
      const cached = await cacheRead(this.infra, key);
      if (cached) return JSON.parse(cached) as unknown;
      const result = await load();
      await cacheWrite(this.infra, key, result, 15);
      return result;
    })();
    this.pending.set(key, task);
    try { return await task; }
    finally { this.pending.delete(key); }
  }

  private async queryFeed(q: z.output<typeof feedQuery>) {
    const filters: SQL[] = [sql`true`];
    if (q.category) {
      const primary = q.category.split(/[\s&]+/)[0];
      filters.push(primary.length > 2 && primary.toLowerCase() !== q.category.toLowerCase()
        ? sql`(v.category ilike ${contains(q.category)} or v.category ilike ${contains(primary)})`
        : sql`v.category ilike ${contains(q.category)}`);
    }
    if (q.area) filters.push(sql`lower(v.area_label) = lower(${q.area})`);
    if (q.q) {
      const pattern = contains(q.q);
      filters.push(sql`(v.title ilike ${pattern} or v.body ilike ${pattern} or v.area_label ilike ${pattern})`);
    }
    if (q.id) filters.push(sql`(v.created_at, v.id) < (${q.createdAt}::timestamptz, ${q.id}::uuid)`);
    const geo = q.lat !== undefined && q.lng !== undefined;
    let distance = sql``;
    if (geo) {
      const { rows: [extension] } = await this.infra.db.execute<{ nspname: string }>(sql`
        select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace
        where e.extname = 'postgis'
      `);
      const schema = sql.identifier(extension.nspname);
      const point = sql`${schema}.st_setsrid(${schema}.st_makepoint(${q.lng}, ${q.lat}), 4326)::${schema}.geography`;
      filters.push(sql`n.status = 'published' and ${schema}.st_dwithin(n.geo, ${point}, ${q.radius})`);
      distance = sql`, ${schema}.st_distance(n.geo, ${point}) / 1000 as distance_km`;
    }
    const { rows } = await this.infra.db.execute<{ id: string; created_at: string }>(sql`
      select ${publicColumns} ${distance}
      from public.public_notices v ${geo ? sql`join public.notices n on n.id = v.id` : sql``}
      where ${sql.join(filters, sql` and `)}
      order by v.created_at desc, v.id desc limit ${q.limit + 1} offset ${q.offset}
    `);
    const data = rows.slice(0, q.limit);
    const last = data.at(-1);
    return { data, nextCursor: rows.length > q.limit && last ? { createdAt: last.created_at, id: last.id } : null };
  }

  @Get('notices/:id')
  async detail(@Param('id', new Validate(idSchema)) id: string, @Res({ passthrough: true }) res: Response) {
    const shared = !res.req.get('authorization') && !res.req.get('cookie');
    const key = 'nn:detail:v1:' + id;
    return this.read(shared, key, res, async () => {
      const { rows: [notice] } = await this.infra.db.execute(sql`
        select ${publicColumns} from public.public_notices v where v.id = ${id}
      `);
      if (!notice) throw new NotFoundException();
      return notice;
    });
  }
}

@Module({ controllers: [FeedController] })
export class FeedModule {}
