import {
  Body, Controller, Delete, ForbiddenException, Get, HttpCode, Module, NotFoundException, Param,
  Patch, Post, Query, Req, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { AdminGuard, AuthModule, SupabaseGuard, type UserRequest } from './auth.js';
import { idSchema, pagination } from './feed.js';
import { BodyDocs, Rate, Validate } from './http.js';
import { Infra } from './infra.js';

const reason = z.string().trim().min(1).max(180);
const details = z.string().trim().max(5000).nullable().optional();
const reportBody = z.object({ notice_id: idSchema, reason, details }).strict();
const moderationStatus = z.enum(['pending', 'in_progress', 'resolved', 'dismissed']);
const supportBody = z.object({
  type: z.enum(['contact_support', 'report_notice', 'report_user', 'safety_inquiry', 'general']),
  name: z.string().trim().max(120).optional(),
  email: z.email().max(254).optional(),
  phone: z.string().trim().max(32).optional(),
  subject: z.string().trim().max(200).optional(),
  message: z.string().trim().min(1).max(5000),
  target_id: z.string().trim().max(160).optional(),
  target_type: z.enum(['notice', 'user', 'other']).optional(),
  reason: reason.optional(),
}).strict();

@ApiTags('reports')
@ApiBearerAuth()
@UseGuards(SupabaseGuard)
@Controller('reports')
class ReportsController {
  constructor(private readonly infra: Infra) {}

  @Post()
  @Rate('report', 5)
  @BodyDocs(reportBody)
  async create(@Req() req: UserRequest, @Body(new Validate(reportBody)) input: z.output<typeof reportBody>) {
    const { rowCount } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      insert into public.notice_reports (notice_id, reporter_id, reason, details)
      select id, ${req.user.id}, ${input.reason}, ${input.details ?? null}::text
      from public.public_notices where id = ${input.notice_id}
    `));
    if (!rowCount) throw new NotFoundException();
    return { accepted: true };
  }
}

@ApiTags('support')
@ApiBearerAuth()
@UseGuards(SupabaseGuard)
@Controller('support/tickets')
class SupportController {
  constructor(private readonly infra: Infra) {}

  @Post()
  @Rate('support', 5)
  @BodyDocs(supportBody)
  async create(@Req() req: UserRequest, @Body(new Validate(supportBody)) input: z.output<typeof supportBody>) {
    const { rows: [row] } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      insert into public.support_tickets (type, name, email, phone, subject, message, target_id, target_type, reason, user_id)
      values (${input.type}, ${input.name ?? null}, ${input.email ?? null}, ${input.phone ?? null}, ${input.subject ?? null},
        ${input.message}, ${input.target_id ?? null}, ${input.target_type ?? null}, ${input.reason ?? null}, ${req.user.id})
      returning id
    `));
    return row;
  }
}

const page = pagination.strict();
type Page = z.output<typeof page>;
const pageByStatus = pagination.extend({ status: moderationStatus.optional() }).strict();
const category = z.object({
  action: z.enum(['create', 'update', 'toggle_active', 'delete']),
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120).optional(),
  icon: z.string().trim().min(1).max(80).optional(),
  color: z.string().trim().min(1).max(40).optional(),
  is_active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(10000).optional(),
}).strict().refine((v) => v.action === 'create' ? !!v.name : !!v.id, 'Name or category ID required');
const noticeAction = z.object({
  action: z.enum(['edit', 'publish', 'unpublish', 'soft_delete', 'hard_delete']),
  patch: z.object({
    title: z.string().trim().min(3).max(120).optional(),
    body: z.string().max(5000).optional(),
    category: z.string().trim().min(1).max(120).optional(),
  }).strict().optional(),
}).strict();
const noticePage = pagination.extend({
  status: z.enum(['published', 'draft', 'removed']).optional(),
  owner: idSchema.optional(),
  reported: z.literal('true').optional(),
}).strict();

@ApiTags('author')
@ApiBearerAuth()
@UseGuards(SupabaseGuard, AdminGuard)
@Controller('author')
class AuthorController {
  constructor(private readonly infra: Infra) {}

  @Get('notices')
  async notices(@Req() req: UserRequest, @Query(new Validate(noticePage)) q: z.output<typeof noticePage>) {
    return (await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      select id, owner_id, title, category, status, created_at, updated_at, views_count, area_label
      from public.notices n
      where true
      ${q.status ? sql`and n.status = ${q.status}` : sql``}
      ${q.owner ? sql`and n.owner_id = ${q.owner}` : sql``}
      ${q.reported ? sql`and exists (select 1 from public.notice_reports r where r.notice_id = n.id)` : sql``}
      order by created_at desc, id desc limit ${q.limit} offset ${q.offset}
    `))).rows;
  }

  @Patch('notices/:id')
  @BodyDocs(noticeAction)
  async mutateNotice(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string,
    @Body(new Validate(noticeAction)) input: z.output<typeof noticeAction>) {
    const { rows: [result] } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      select public.author_mutate_notice(${id}, ${input.action}, ${JSON.stringify(input.patch ?? {})}::jsonb) as result
    `));
    return result.result;
  }

  @Get('reports')
  async reports(@Req() req: UserRequest, @Query(new Validate(pageByStatus)) q: z.output<typeof pageByStatus>) {
    return (await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      select id, notice_id, reporter_id, reason, details, status, created_at
      from public.notice_reports where true ${q.status ? sql`and status = ${q.status}` : sql``}
      order by created_at desc, id desc limit ${q.limit} offset ${q.offset}
    `))).rows;
  }

  @Patch('reports/:id')
  @HttpCode(204)
  async updateReport(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string,
    @Body(new Validate(z.object({ status: moderationStatus }).strict())) input: { status: string }) {
    const { rowCount } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      update public.notice_reports set status = ${input.status} where id = ${id}
    `));
    if (!rowCount) throw new NotFoundException();
  }

  @Delete('reports/:id')
  @HttpCode(204)
  async deleteReport(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string) {
    const { rowCount } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      delete from public.notice_reports where id = ${id}
    `));
    if (!rowCount) throw new NotFoundException();
  }

  @Get('categories')
  async categories(@Req() req: UserRequest, @Query(new Validate(page)) q: Page) {
    return (await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      select id, name, slug, icon, color, is_active, sort_order, created_at, updated_at
      from public.categories order by sort_order, id limit ${q.limit} offset ${q.offset}
    `))).rows;
  }

  @Post('categories')
  @BodyDocs(category)
  async mutateCategory(@Req() req: UserRequest, @Body(new Validate(category)) v: z.output<typeof category>) {
    const { rows: [result] } = await this.infra.asUser(req.user.id, (tx) => tx.execute(sql`
      select public.author_manage_category(${v.action}, ${v.id ?? null}, ${v.name ?? null},
        ${v.slug ?? null}, ${v.icon ?? null}, ${v.color ?? null}, ${v.is_active ?? null}, ${v.sort_order ?? null}) as result
    `));
    return result.result;
  }
}

const userPage = pagination.extend({ search: z.string().trim().max(120).optional() }).strict();

@ApiTags('users')
@ApiBearerAuth()
@UseGuards(SupabaseGuard, AdminGuard)
@Controller('author/users')
class UsersController {
  constructor(private readonly infra: Infra) {}

  @Get()
  async list(@Query(new Validate(userPage)) q: z.output<typeof userPage>) {
    const pattern = q.search ? `%${q.search.replace(/[\\%_]/g, '\\$&')}%` : null;
    const { rows } = await this.infra.db.execute(sql`
      select u.id, u.email, p.display_name, u.created_at, u.last_sign_in_at,
        (u.email_confirmed_at is not null) as is_confirmed
      from auth.users u left join public.profiles p on p.id = u.id
      ${pattern ? sql`where u.email ilike ${pattern} or p.display_name ilike ${pattern}` : sql``}
      order by u.created_at desc, u.id desc limit ${q.limit + 1} offset ${q.offset}
    `);
    return { data: rows.slice(0, q.limit), hasMore: rows.length > q.limit };
  }

  @Patch(':id')
  @HttpCode(204)
  async update(@Req() req: UserRequest, @Param('id', new Validate(idSchema)) id: string,
    @Body(new Validate(z.object({ display_name: z.string().trim().min(1).max(120) }).strict())) input: { display_name: string }) {
    if (req.user.role !== 'super_admin') throw new ForbiddenException();
    await this.infra.db.transaction(async (tx) => {
      const { rowCount } = await tx.execute(sql`
        select user_id from public.admin_roles where user_id = ${req.user.id} and role = 'super_admin' for share
      `);
      if (!rowCount) throw new ForbiddenException();
      const { rowCount: changed } = await tx.execute(sql`
        update public.profiles set display_name = ${input.display_name} where id = ${id}
      `);
      if (!changed) throw new NotFoundException();
      await tx.execute(sql`
        insert into public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
        values (${req.user.id}, 'edit_display_name', 'user', ${id}, '{}'::jsonb)
      `);
    });
  }
}

@Module({ imports: [AuthModule], controllers: [ReportsController] })
export class ReportsModule {}
@Module({ imports: [AuthModule], controllers: [SupportController] })
export class SupportModule {}
@Module({ imports: [AuthModule], controllers: [AuthorController] })
export class AuthorModule {}
@Module({ imports: [AuthModule], controllers: [UsersController] })
export class UsersModule {}
