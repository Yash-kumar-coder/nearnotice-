import {
  Body, Controller, Delete, HttpCode, HttpStatus, Module, NotFoundException, Param,
  Patch, Post, Req, UploadedFile, UseGuards, UseInterceptors, BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { AuthModule, SupabaseGuard, type UserRequest } from './auth.js';
import { idSchema } from './feed.js';
import { BodyDocs, Rate, Validate } from './http.js';
import { Infra } from './infra.js';
import { Jobs, JobsModule, NoticeImages } from './jobs.js';

const asset = z.url().regex(/^https:\/\//).max(2048);
export const noticeBody = z.object({
  title: z.string().trim().min(3).max(120),
  body: z.string().max(5000).nullable().optional(),
  category: z.string().trim().min(1).max(120),
  area_label: z.string().trim().min(2).max(160),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  price: z.number().min(0).max(99999999.99).nullable().optional(),
  contact_number: z.string().trim().max(32).nullable().optional(),
  contact_type: z.enum(['call', 'whatsapp', 'both']).nullable().optional(),
  status: z.enum(['draft', 'published']).optional(),
  image_path: asset.nullable().optional(),
  images: z.array(asset).max(8).optional(),
}).strict();
const paired = (value: { latitude?: number | null; longitude?: number | null }) =>
  ('latitude' in value) === ('longitude' in value) && (value.latitude == null) === (value.longitude == null);
const create = noticeBody.refine(paired, 'Supply both coordinates');
const patch = noticeBody.partial().refine(paired, 'Supply both coordinates')
  .refine((body) => Object.keys(body).length > 0, 'No changes supplied');

type NoticeState = { id: string; status: string; area_label: string; latitude: string | null; longitude: string | null };
const state = sql`id, status, area_label, latitude, longitude`;

@ApiTags('notices')
@ApiBearerAuth()
@UseGuards(SupabaseGuard)
@Controller('notices')
class NoticesController {
  constructor(private readonly infra: Infra, private readonly jobs: Jobs, private readonly images: NoticeImages) {}

  private async afterWrite(req: UserRequest, notice: NoticeState, publish: boolean) {
    const send = async (work: Parameters<Jobs['run']>[0]) => {
      try { await this.jobs.run(work); }
      catch { req.log.warn({ kind: work.kind, noticeId: notice.id }, 'notice saved but background work failed'); }
    };
    if (publish) await send({ kind: 'notification', noticeId: notice.id });
    if (notice.latitude === null && notice.longitude === null) {
      await send({ kind: 'geocode', noticeId: notice.id, area: notice.area_label });
    }
  }

  @Post()
  @Rate('notice-create', 6)
  @BodyDocs(create)
  async create(@Req() req: UserRequest, @Body(new Validate(create)) input: z.output<typeof create>) {
    const fields = { ...input, owner_id: req.user.id };
    const entries = Object.entries(fields);
    const { rows: [notice] } = await this.infra.asUser(req.user.id, (tx) => tx.execute<NoticeState>(sql`
      insert into public.notices (${sql.join(entries.map(([key]) => sql.identifier(key)), sql`, `)})
      values (${sql.join(entries.map(([key, value]) => key === 'images' ? sql`${sql.param(value)}::text[]` : sql`${value}`), sql`, `)})
      returning ${state}
    `));
    await this.afterWrite(req, notice, notice.status === 'published');
    return notice;
  }

  @Patch(':id')
  @BodyDocs(patch)
  async update(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string,
    @Body(new Validate(patch)) input: z.output<typeof patch>) {
    const fields = 'area_label' in input && !('latitude' in input)
      ? { ...input, latitude: null, longitude: null } : input;
    const changes = Object.entries(fields).map(([key, value]) =>
      sql`${sql.identifier(key)} = ${key === 'images' ? sql`${sql.param(value)}::text[]` : sql`${value}`}`);
    const { notice, publish } = await this.infra.asUser(req.user.id, async (tx) => {
      const { rows: [before] } = await tx.execute<{ status: string }>(sql`
        select status from public.notices
        where id = ${id} and owner_id = ${req.user.id} and status <> 'removed' for update
      `);
      if (!before) throw new NotFoundException();
      const { rows: [notice] } = await tx.execute<NoticeState>(sql`
        update public.notices set ${sql.join(changes, sql`, `)}
        where id = ${id} and owner_id = ${req.user.id} returning ${state}
      `);
      return { notice, publish: before.status !== 'published' && notice.status === 'published' };
    });
    await this.afterWrite(req, notice, publish);
    return notice;
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async delete(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string) {
    const { rowCount } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      delete from public.notices where id = ${id} and owner_id = ${req.user.id}
    `));
    if (!rowCount) throw new NotFoundException();
  }

  @Post('images')
  @Rate('notice-image', 8)
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, fields: 0, files: 1, parts: 2 } }))
  async image(@Req() req: UserRequest, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file?.buffer.length) throw new BadRequestException('Image file required');
    const { key, ...urls } = await this.images.upload(req.user.id, file.buffer);
    await this.jobs.run({ kind: 'thumbnail', key });
    return urls;
  }
}

@Controller('notices')
class ViewsController {
  constructor(private readonly jobs: Jobs) {}

  @Post(':id/view')
  @Rate('notice-view', 45)
  @HttpCode(HttpStatus.ACCEPTED)
  async view(@Param('id', new Validate(idSchema)) id: string) {
    await this.jobs.view(id);
  }
}

@Module({ imports: [AuthModule, JobsModule], controllers: [NoticesController, ViewsController] })
export class NoticesModule {}
