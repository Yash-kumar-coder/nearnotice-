import { Global, Injectable, Module, OnApplicationShutdown } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import Redis from 'ioredis';
import { z } from 'zod';

const optional = z.preprocess((v) => v === '' ? undefined : v, z.string().min(1).optional());
const url = z.url();
const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: url.regex(/^postgres(?:ql)?:\/\//),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  REDIS_URL: optional.refine((v) => !v || /^rediss?:\/\//.test(v)),
  SUPABASE_URL: url,
  SUPABASE_JWT_SECRET: optional.refine((v) => !v || v.length >= 32),
  SUPABASE_JWKS_URL: optional.refine((v) => !v || url.safeParse(v).success),
  SUPABASE_STORAGE_KEY: optional,
  CORS_ORIGINS: z.string().default('http://localhost:5173').transform((s) => s.split(',').map((v) => v.trim()))
    .refine((origins) => origins.every((origin) => {
      try { return new URL(origin).origin === origin && /^https?:\/\//.test(origin); }
      catch { return false; }
    })),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(4).default(0),
  ENABLE_DOCS: z.enum(['true', 'false']).default('false'),
  NOMINATIM_USER_AGENT: z.string().min(1).default('NearNotice/1.0 (+https://github.com/Yash-kumar-coder/nearnotice-)'),
  R2_ACCOUNT_ID: optional.refine((v) => !v || /^[a-f0-9]{32}$/.test(v)),
  R2_ACCESS_KEY_ID: optional,
  R2_SECRET_ACCESS_KEY: optional,
  R2_BUCKET: optional,
  R2_PUBLIC_URL: optional.refine((v) => !v || url.safeParse(v).success),
}).refine((v) => {
  const r2 = [v.R2_ACCOUNT_ID, v.R2_ACCESS_KEY_ID, v.R2_SECRET_ACCESS_KEY, v.R2_BUCKET, v.R2_PUBLIC_URL];
  return r2.every(Boolean) || r2.every((entry) => !entry);
}, 'Configure all R2 settings together').refine((v) => v.NODE_ENV !== 'production' || v.REDIS_URL,
  'Production requires shared Redis');

type Settings = z.infer<typeof configSchema>;

@Injectable()
export class Infra implements OnApplicationShutdown {
  readonly pool: Pool;
  readonly db;
  readonly redis?: Redis;

  constructor(readonly config: ConfigService<Settings, true>) {
    this.pool = new Pool({
      connectionString: config.get('DATABASE_URL', { infer: true }),
      max: config.get('DB_POOL_MAX', { infer: true }),
      connectionTimeoutMillis: 3000,
      query_timeout: 8000,
    });
    this.pool.on('error', (error) => console.error('Idle database connection failed', error.name));
    this.db = drizzle(this.pool);
    const redisUrl = config.get('REDIS_URL', { infer: true });
    if (redisUrl) {
      this.redis = new Redis(redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 2000 });
      this.redis.on('error', () => {});
    }
  }

  asUser<T>(id: string, use: (tx: Parameters<Parameters<typeof this.db.transaction>[0]>[0]) => Promise<T>) {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`set local role authenticated`);
      await tx.execute(sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: id, role: 'authenticated' })}, true)`);
      return use(tx);
    });
  }

  async onApplicationShutdown() {
    this.redis?.disconnect();
    await this.pool.end();
  }
}

@Global()
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, validate: (env) => configSchema.parse(env) })],
  providers: [Infra],
  exports: [Infra],
})
export class InfraModule {}
