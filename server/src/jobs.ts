import {
  BadRequestException, Controller, Get, Injectable, Module, OnApplicationBootstrap,
  OnModuleDestroy, Query, ServiceUnavailableException,
} from '@nestjs/common';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { Queue, Worker } from 'bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import sharp from 'sharp';
import { z } from 'zod';
import { Infra } from './infra.js';
import { cacheRead, cacheWrite, Rate, redisRequired, Validate } from './http.js';
import { coordinates } from './feed.js';

const geoSchema = z.union([
  z.object({ q: z.string().trim().min(2).max(160) }).strict(),
  z.object(coordinates).strict(),
]);
type Place = { lat: string; lon: string; display_name: string; address?: Record<string, string> };
type GeoQuery = z.output<typeof geoSchema>;

@Injectable()
export class Geocoding {
  private readonly inFlight = new Map<string, Promise<Place | null>>();
  private readonly local = new Map<string, { value: Place | null; expires: number }>();
  private nextRequest = 0;

  constructor(private readonly infra: Infra) {}

  async lookup(query: GeoQuery): Promise<Place | null> {
    const reverse = 'lat' in query;
    const params = new URLSearchParams({ format: 'json', addressdetails: '1' });
    if (reverse) {
      params.set('lat', query.lat.toFixed(3));
      params.set('lon', query.lng.toFixed(3));
    } else {
      params.set('q', query.q.trim().toLowerCase());
      params.set('limit', '1');
    }
    const key = 'nn:geo:' + createHash('sha256').update(params.toString()).digest('hex');
    const local = this.local.get(key);
    if (local && local.expires > Date.now()) return local.value;
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    if (this.inFlight.size >= 32) throw new ServiceUnavailableException('Geocoder busy');
    const task = (async () => {
      const cached = await cacheRead(this.infra, key);
      if (cached) return JSON.parse(cached) as Place | null;
      // Debounce identical lookups and enforce the provider's global one-request-per-second limit.
      await new Promise((resolve) => setTimeout(resolve, 150));
      const now = Date.now();
      const available = this.infra.redis
        ? await redisRequired(this.infra.redis.set('nn:geo:slot', '1', 'PX', 1100, 'NX'))
        : now >= this.nextRequest;
      if (!available) throw new ServiceUnavailableException('Geocoder busy');
      this.nextRequest = now + 1100;
      const response = await fetch(`https://nominatim.openstreetmap.org/${reverse ? 'reverse' : 'search'}?${params}`, {
        headers: { 'User-Agent': this.infra.config.get('NOMINATIM_USER_AGENT', { infer: true }), 'Accept-Language': 'en' },
        signal: AbortSignal.timeout(5000),
      }).catch(() => null);
      if (!response?.ok) throw new ServiceUnavailableException('Geocoder unavailable');
      const data = await response.json() as Place | Place[];
      const value = Array.isArray(data) ? data[0] ?? null : data;
      await cacheWrite(this.infra, key, value, 86400);
      if (this.local.size >= 512) this.local.delete(this.local.keys().next().value!);
      this.local.set(key, { value, expires: now + 86400000 });
      return value;
    })();
    this.inFlight.set(key, task);
    try { return await task; }
    finally { this.inFlight.delete(key); }
  }
}

@Injectable()
export class NoticeImages {
  private readonly r2?: S3Client;
  private readonly bucket?: string;
  private readonly publicBase?: string;
  private readonly supabaseKey?: string;

  constructor(private readonly infra: Infra) {
    const { config } = infra;
    const account = config.get('R2_ACCOUNT_ID', { infer: true });
    this.bucket = config.get('R2_BUCKET', { infer: true });
    this.publicBase = config.get('R2_PUBLIC_URL', { infer: true });
    this.supabaseKey = config.get('SUPABASE_STORAGE_KEY', { infer: true });
    if (account) this.r2 = new S3Client({
      region: 'auto',
      endpoint: `https://${account}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: config.get('R2_ACCESS_KEY_ID', { infer: true })!,
        secretAccessKey: config.get('R2_SECRET_ACCESS_KEY', { infer: true })!,
      },
    });
  }

  private async put(key: string, bytes: Buffer) {
    if (this.r2) {
      await this.r2.send(new PutObjectCommand({
        Bucket: this.bucket, Key: key, Body: bytes, ContentType: 'image/webp',
        CacheControl: 'public, max-age=31536000, immutable',
      }), { abortSignal: AbortSignal.timeout(10000) });
      return;
    }
    const config = this.infra.config;
    if (!this.supabaseKey) throw new ServiceUnavailableException('Image storage is not configured');
    const response = await fetch(new URL(`/storage/v1/object/notice-images/${key}`, config.get('SUPABASE_URL', { infer: true })), {
      method: 'POST',
      headers: {
        apikey: this.supabaseKey,
        ...(this.supabaseKey.startsWith('eyJ') ? { Authorization: `Bearer ${this.supabaseKey}` } : {}),
        'Content-Type': 'image/webp',
        'x-upsert': 'true',
        'cache-control': '31536000',
      },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new ServiceUnavailableException('Image storage unavailable');
  }

  private url(key: string) {
    const base = this.publicBase ?? new URL('/storage/v1/object/public/notice-images', this.infra.config.get('SUPABASE_URL', { infer: true })).href;
    return `${base.replace(/\/$/, '')}/${key}`;
  }

  async upload(owner: string, bytes: Buffer) {
    const pipeline = sharp(bytes, { limitInputPixels: 25_000_000 });
    const metadata = await pipeline.metadata().catch(() => null);
    if (!metadata?.format || !['jpeg', 'png', 'webp', 'gif'].includes(metadata.format)) {
      throw new BadRequestException('Unsupported image');
    }
    const webp = await pipeline.rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 }).toBuffer().catch(() => null);
    if (!webp) throw new BadRequestException('Invalid image');
    const key = `${owner}/${randomUUID()}`;
    await this.put(`${key}.webp`, webp);
    return { key, url: this.url(`${key}.webp`), thumbnailUrl: this.url(`${key}-thumb.webp`) };
  }

  async thumbnail(key: string) {
    let source: Buffer;
    if (this.r2) {
      const result = await this.r2.send(new GetObjectCommand({ Bucket: this.bucket, Key: `${key}.webp` }),
        { abortSignal: AbortSignal.timeout(10000) });
      source = Buffer.from(await result.Body!.transformToByteArray());
    } else {
      const response = await fetch(this.url(`${key}.webp`), { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new ServiceUnavailableException('Image storage unavailable');
      source = Buffer.from(await response.arrayBuffer());
    }
    const thumb = await sharp(source).resize({ width: 320, height: 320, fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
    await this.put(`${key}-thumb.webp`, thumb);
  }
}

type Work =
  | { kind: 'notification'; noticeId: string }
  | { kind: 'thumbnail'; key: string }
  | { kind: 'geocode'; noticeId: string; area: string }
  | { kind: 'flush-views' };

const activeViews = 'nn:{views}:active';
const pendingViews = 'nn:{views}:pending';
const batchKey = 'nn:{views}:batch';

@Injectable()
export class Jobs implements OnApplicationBootstrap, OnModuleDestroy {
  private queue?: Queue<Work>;
  private worker?: Worker<Work>;

  constructor(private readonly infra: Infra, private readonly geo: Geocoding, private readonly images: NoticeImages) {}

  async onApplicationBootstrap() {
    const redis = this.infra.redis;
    if (!redis) return;
    this.queue = new Queue<Work>('nearnotice', { connection: { ...redis.options, commandTimeout: undefined, enableOfflineQueue: true } });
    this.worker = new Worker<Work>('nearnotice', (job) => this.process(job.data), {
      connection: { ...redis.options, commandTimeout: undefined, maxRetriesPerRequest: null, enableOfflineQueue: true },
      concurrency: 2,
    });
    this.queue.on('error', (error) => console.error('Queue connection failed', error.name));
    this.worker.on('error', (error) => console.error('Worker connection failed', error.name));
    this.worker.on('failed', (job, error) => console.error('Background work failed', job?.name, error.name));
    await this.queue.upsertJobScheduler('flush-views', { every: 15000 }, {
      name: 'flush-views', data: { kind: 'flush-views' }, opts: { removeOnComplete: true, removeOnFail: 100 },
    });
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  async run(work: Work) {
    if (!this.queue) return this.process(work);
    await redisRequired(this.queue.add(work.kind, work, {
      attempts: 4, backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: true, removeOnFail: 100,
    }));
  }

  async view(id: string) {
    if (!this.infra.redis) {
      await this.infra.db.execute(sql`select public.increment_notice_views(${id}::uuid)`);
      return;
    }
    await redisRequired(this.infra.redis.hincrby(activeViews, id, 1));
  }

  private async flush() {
    const redis = this.infra.redis!;
    const batch = await this.infra.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(67293581)`);
      const batch = await redis.eval(`
        local batch = redis.call('GET', KEYS[3])
        if batch then return batch end
        if redis.call('EXISTS', KEYS[1]) == 0 then return false end
        redis.call('RENAME', KEYS[1], KEYS[2])
        redis.call('SET', KEYS[3], ARGV[1])
        return ARGV[1]
      `, 3, activeViews, pendingViews, batchKey, randomUUID()) as string | null;
      if (!batch) return null;
      const { rowCount } = await tx.execute(sql`
        insert into nn_private.view_flush (singleton, batch) values (true, ${batch})
        on conflict (singleton) do update set batch = excluded.batch
        where view_flush.batch <> excluded.batch
      `);
      if (rowCount) {
        const counts = JSON.stringify(await redis.hgetall(pendingViews));
        await tx.execute(sql`
          update public.notices n
          set views_count = least(coalesce(n.views_count, 0)::bigint + v.value::bigint, 2147483647)::int
          from jsonb_each_text(${counts}::jsonb) v
          where n.id = v.key::uuid and n.status = 'published' and n.expires_at > now()
        `);
      }
      return batch;
    });
    if (batch) await redis.eval(`
      if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1], KEYS[2]) end
    `, 2, batchKey, pendingViews, batch);
  }

  private async process(work: Work) {
    switch (work.kind) {
      case 'flush-views': return this.flush();
      case 'thumbnail': return this.images.thumbnail(work.key);
      case 'notification':
        await this.infra.db.execute(sql`select pg_notify('nearnotice_notice_published', ${work.noticeId})`);
        return;
      case 'geocode': {
        const place = await this.geo.lookup({ q: work.area });
        if (!place) return;
        const lat = coordinates.lat.safeParse(place.lat);
        const lng = coordinates.lng.safeParse(place.lon);
        if (!lat.success || !lng.success) return;
        await this.infra.db.execute(sql`
          update public.notices set latitude = ${lat.data}, longitude = ${lng.data}
          where id = ${work.noticeId} and area_label = ${work.area} and latitude is null and longitude is null
        `);
      }
    }
  }
}

@Controller('geocode')
class GeocodeController {
  constructor(private readonly geo: Geocoding) {}

  @Get()
  @Rate('geocode', 8)
  lookup(@Query(new Validate(geoSchema)) query: GeoQuery) {
    return this.geo.lookup(query);
  }
}

@Module({ controllers: [GeocodeController], providers: [Jobs, NoticeImages, Geocoding], exports: [Jobs, NoticeImages] })
export class JobsModule {}
