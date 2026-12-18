import {
  CanActivate, ExecutionContext, ForbiddenException, Injectable, Module,
  HttpException, UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { Infra } from './infra.js';
import { redisRequired } from './http.js';

type Profile = { id: string; display_name: string | null; role: string | null };
export type UserRequest = Request & { user: Profile };

@Injectable()
export class Limits implements CanActivate {
  private readonly memory = new Map<string, number>();
  private minute = -1;

  constructor(private readonly infra: Infra, private readonly reflector: Reflector) {}

  async check(key: string, limit: number) {
    const minute = Math.floor(Date.now() / 60000);
    let count: number;
    if (this.infra.redis) {
      count = Number(await redisRequired(this.infra.redis.eval(
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],65) end; return n",
        1, `nn:limit:${minute}:${key}`,
      )));
    } else {
      if (minute !== this.minute) {
        this.memory.clear();
        this.minute = minute;
      }
      count = (this.memory.get(key) ?? 0) + 1;
      if (this.memory.size < 10000 || this.memory.has(key)) this.memory.set(key, count);
      else throw new HttpException("Too many requests", 429);
    }
    if (count > limit) throw new HttpException("Too many requests", 429);
  }

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<Request>();
    if (req.path === '/health' || req.path === '/ready') return true;
    const rate = this.reflector.getAllAndOverride<{ scope: string; limit: number }>('rate', [ctx.getHandler(), ctx.getClass()]);
    await this.check(`ip:${req.ip}`, 180);
    if (rate) await this.check(`${rate.scope}:ip:${req.ip}`, rate.limit);
    return true;
  }
}

@Injectable()
export class SupabaseGuard implements CanActivate {
  private readonly issuer;
  private readonly jwks;
  private readonly secret;

  constructor(private readonly infra: Infra, private readonly limits: Limits, private readonly reflector: Reflector) {
    const config = infra.config;
    this.issuer = new URL('/auth/v1', config.get('SUPABASE_URL', { infer: true })).href;
    this.jwks = createRemoteJWKSet(new URL(config.get('SUPABASE_JWKS_URL', { infer: true }) ?? `${this.issuer}/.well-known/jwks.json`));
    this.secret = config.get('SUPABASE_JWT_SECRET', { infer: true });
  }

  async canActivate(ctx: ExecutionContext) {
    const req = ctx.switchToHttp().getRequest<UserRequest>();
    const token = req.get('authorization')?.match(/^Bearer ([^ ]+)$/i)?.[1];
    if (!token) throw new UnauthorizedException();
    let id: string;
    try {
      const options = { issuer: this.issuer, audience: 'authenticated', requiredClaims: ['exp', 'sub'] };
      const { payload } = this.secret
        ? await jwtVerify(token, new TextEncoder().encode(this.secret), { ...options, algorithms: ['HS256'] })
        : await jwtVerify(token, this.jwks, { ...options, algorithms: ['ES256', 'RS256'] });
      if (payload.role !== 'authenticated' || payload.is_anonymous === true) throw new Error();
      id = z.uuid().parse(payload.sub);
    } catch {
      throw new UnauthorizedException();
    }
    const rate = this.reflector.getAllAndOverride<{ scope: string; limit: number }>('rate', [ctx.getHandler(), ctx.getClass()]);
    await this.limits.check(`user:${id}`, 120);
    if (rate) await this.limits.check(`${rate.scope}:user:${id}`, rate.limit);
    const { rows: [profile] } = await this.infra.db.execute<Profile>(sql`
      select p.id, p.display_name, r.role from public.profiles p
      left join public.admin_roles r on r.user_id = p.id where p.id = ${id}
    `);
    if (!profile) throw new ForbiddenException('Confirmed profile required');
    req.user = profile;
    return true;
  }
}

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    const { user } = ctx.switchToHttp().getRequest<UserRequest>();
    if (!['admin', 'author_admin', 'super_admin'].includes(user?.role ?? '')) throw new ForbiddenException();
    return true;
  }
}

@Module({ providers: [Limits, SupabaseGuard, AdminGuard], exports: [Limits, SupabaseGuard, AdminGuard] })
export class AuthModule {}
