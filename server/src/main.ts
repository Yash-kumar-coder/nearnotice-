import 'reflect-metadata';
import { Controller, Get, Module, ServiceUnavailableException, ValidationPipe } from '@nestjs/common';
import { NestFactory, APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import helmet from 'helmet';
import pino from 'pino';
import { pinoHttp } from 'pino-http';
import { AuthModule, Limits } from './auth.js';
import { FeedModule } from './feed.js';
import { Errors } from './http.js';
import { Infra, InfraModule } from './infra.js';
import { JobsModule } from './jobs.js';
import { AuthorModule, ReportsModule, SupportModule, UsersModule } from './moderation.js';
import { NoticesModule } from './notices.js';

@Controller()
class HealthController {
  constructor(private readonly infra: Infra) {}

  @Get('ready')
  async ready() {
    try {
      await Promise.all([this.infra.pool.query('select 1'), this.infra.redis?.ping()]);
      return { status: 'ready' };
    } catch {
      throw new ServiceUnavailableException();
    }
  }

  @Get('health')
  health() { return { status: 'ok' }; }
}

@Module({
  imports: [InfraModule, AuthModule, FeedModule, JobsModule, NoticesModule, ReportsModule, SupportModule, AuthorModule, UsersModule],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useExisting: Limits }],
})
class AppModule {}

export async function createApp() {
  const logger = pino();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: false,
    logger: {
      log: (message) => logger.info({ message }, 'Nest'),
      error: (message) => logger.error({ message }, 'Nest'),
      warn: (message) => logger.warn({ message }, 'Nest'),
    },
  });
  const { config } = app.get(Infra);
  app.set('trust proxy', config.get('TRUST_PROXY_HOPS', { infer: true }));
  app.use(pinoHttp({
    logger,
    customLogLevel: (_, res, err) => err || res.statusCode >= 500 ? 'error' : 'info',
    genReqId: () => randomUUID(),
    serializers: {
      req: (req) => ({ id: req.id, method: req.method }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  }));
  app.use((_req: unknown, res: { setHeader(name: string, value: string): void }, next: () => void) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  const docs = config.get('NODE_ENV', { infer: true }) !== 'production' || config.get('ENABLE_DOCS', { infer: true }) === 'true';
  app.use(helmet(docs ? { contentSecurityPolicy: { directives: {
    scriptSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'https://validator.swagger.io'],
  } } } : {}));
  app.enableCors({ origin: config.get('CORS_ORIGINS', { infer: true }), methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'], maxAge: 600 });
  app.useBodyParser('json', { limit: '64kb' });
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  app.useGlobalFilters(new Errors());
  if (docs) {
    const config = new DocumentBuilder().setTitle('NearNotice API').setVersion('1').addBearerAuth().build();
    SwaggerModule.setup('docs', app, () => SwaggerModule.createDocument(app, config));
  }
  app.enableShutdownHooks();
  return app;
}

if (require.main === module) {
  void createApp().then((app) => app.listen(app.get(Infra).config.get('PORT', { infer: true }), '0.0.0.0'));
}
