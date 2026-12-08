import {
  ArgumentsHost, BadRequestException, Catch, ExceptionFilter, HttpException, PipeTransform,
  ServiceUnavailableException, SetMetadata,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiBody, type ApiBodyOptions } from '@nestjs/swagger';
import { z } from 'zod';
import { Infra } from './infra.js';

export const BodyDocs = (schema: z.ZodType) => ApiBody({
  schema: z.toJSONSchema(schema, { io: 'input', target: 'openapi-3.0' }) as Extract<ApiBodyOptions, { schema: unknown }>['schema'],
});

export const Rate = (scope: string, limit: number) => SetMetadata('rate', { scope, limit });

export class Validate<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(private readonly schema: S) {}
  transform(value: unknown): z.output<S> {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      throw new BadRequestException(parsed.error.issues.map((issue) => ({
        field: issue.path.join('.'), message: issue.message,
      })));
    }
    return parsed.data;
  }
}

@Catch()
export class Errors implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const req = host.switchToHttp().getRequest<Request>();
    const res = host.switchToHttp().getResponse<Response>();
    const pg = (error as { cause?: { code?: string } })?.cause?.code;
    const dbStatus = pg === 'P0002' ? 404 : pg === '42501' ? 403 :
      pg === '23505' || pg === '23503' ? 409 : pg?.startsWith('22') || pg === '23514' ? 400 : 500;
    const status = error instanceof HttpException ? error.getStatus() : dbStatus;
    if (status >= 500) req.log.error({ type: (error as Error)?.name, pg }, 'request failed');
    res.set('Cache-Control', 'no-store').status(status).json({
      statusCode: status,
      error: error instanceof HttpException ? error.getResponse() :
        status < 500 ? 'Database rejected the operation' : 'Internal server error',
    });
  }
}

export async function redisRequired<T>(operation: Promise<T>): Promise<T> {
  try { return await operation; }
  catch { throw new ServiceUnavailableException('Redis temporarily unavailable'); }
}

export async function cacheRead(infra: Infra, key: string) {
  return infra.redis?.get(key).catch(() => null);
}

export async function cacheWrite(infra: Infra, key: string, value: unknown, ttl: number) {
  await infra.redis?.set(key, JSON.stringify(value), 'EX', ttl).catch(() => {});
}
