import { z } from 'zod';

import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Param,
    ParseUUIDPipe,
    Post,
    Put,
    Query,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { tl } from '../../wave-language';
import {
    KB_ALIASES_MAX,
    KB_CONTENT_MAX,
    KB_TAG_MAX,
    KB_TAGS_MAX,
    KB_TERM_TEXT_MAX,
    KB_TERM_TITLE_MAX,
    KB_TITLE_MAX,
    WaveKbService,
} from './wave-kb.service';

const tags = z.array(z.string().max(KB_TAG_MAX * 2)).max(KB_TAGS_MAX * 2);
const articleSchema = z.object({
    title: z.string().max(KB_TITLE_MAX * 2),
    content: z.string().max(KB_CONTENT_MAX + 1),
    tags: tags.default([]),
});
const articlePatchSchema = z.object({
    title: z
        .string()
        .max(KB_TITLE_MAX * 2)
        .optional(),
    content: z
        .string()
        .max(KB_CONTENT_MAX + 1)
        .optional(),
    tags: tags.optional(),
    archived: z.boolean().optional(),
});
const termSchema = z.object({
    title: z.string().max(KB_TERM_TITLE_MAX * 2),
    aliases: z
        .array(z.string().max(KB_TERM_TITLE_MAX * 2))
        .max(KB_ALIASES_MAX * 2)
        .default([]),
    text: z.string().max(KB_TERM_TEXT_MAX * 2),
});
const rememberSchema = z.object({
    text: z.string().min(1).max(1000),
    replace: z.string().max(1000).optional(),
});
const forgetSchema = z.object({ text: z.string().min(1).max(1000) });

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
    const result = schema.safeParse(body ?? {});
    if (!result.success) {
        const issue = result.error.issues[0];
        throw new BadRequestException(
            issue
                ? `${issue.path.join('.') || 'body'}: ${issue.message}`
                : tl('Invalid request', 'Неверный запрос'),
        );
    }
    return result.data;
}

/**
 * Wave: «База знаний» ассистента — статьи (с историей версий и архивом), «О вашей панели», словарь, перенос словаря
 * nodeservice. Только для администратора панели.
 */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/assistant/knowledge')
export class WaveKbController {
    constructor(private readonly kb: WaveKbService) {}

    // ── Статьи ──

    @Get('articles')
    @HttpCode(HttpStatus.OK)
    async list(@Query('q') query?: string, @Query('archived') archived?: string) {
        return {
            response: {
                items: await this.kb.list((query ?? '').slice(0, 200), archived === 'true'),
            },
        };
    }

    @Get('articles/:uuid')
    @HttpCode(HttpStatus.OK)
    async get(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.kb.get(uuid) };
    }

    @Post('articles')
    @HttpCode(HttpStatus.OK)
    async create(@Body() body: unknown) {
        return { response: await this.kb.create(parse(articleSchema, body), 'owner') };
    }

    @Put('articles/:uuid')
    @HttpCode(HttpStatus.OK)
    async update(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.kb.update(uuid, parse(articlePatchSchema, body), 'owner') };
    }

    @Delete('articles/:uuid')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const article = await this.kb.remove(uuid);
        return { response: { removed: true, title: article.title } };
    }

    @Get('articles/:uuid/versions')
    @HttpCode(HttpStatus.OK)
    async versions(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: { items: await this.kb.versions(uuid) } };
    }

    @Post('articles/:uuid/versions/:version/revert')
    @HttpCode(HttpStatus.OK)
    async revert(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @Param('version', ParseUUIDPipe) version: string,
    ) {
        return { response: await this.kb.revert(uuid, version) };
    }

    // ── «О вашей панели»: правка запомненного прямо под ответом ──

    @Post('about/remember')
    @HttpCode(HttpStatus.OK)
    async remember(@Body() body: unknown) {
        const input = parse(rememberSchema, body);
        const result = await this.kb.remember(input.text, {
            editor: 'owner',
            replace: input.replace ?? null,
        });
        return {
            response: {
                changed: result.changed,
                text: result.text,
                title: result.article.title,
            },
        };
    }

    @Post('about/forget')
    @HttpCode(HttpStatus.OK)
    async forget(@Body() body: unknown) {
        const removed = await this.kb.forget(parse(forgetSchema, body).text);
        return { response: { removed, title: (await this.kb.about()).title } };
    }

    // ── Словарь ──

    @Get('terms')
    @HttpCode(HttpStatus.OK)
    async terms() {
        return { response: { items: await this.kb.terms() } };
    }

    @Post('terms')
    @HttpCode(HttpStatus.OK)
    async createTerm(@Body() body: unknown) {
        return { response: await this.kb.createTerm(parse(termSchema, body), 'owner') };
    }

    @Put('terms/:uuid')
    @HttpCode(HttpStatus.OK)
    async updateTerm(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.kb.updateTerm(uuid, parse(termSchema, body)) };
    }

    @Delete('terms/:uuid')
    @HttpCode(HttpStatus.OK)
    async removeTerm(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const term = await this.kb.removeTerm(uuid);
        return { response: { removed: true, title: term.title } };
    }

    // ── Перенос словаря nodeservice ──

    @Get('import')
    @HttpCode(HttpStatus.OK)
    async importReport() {
        return { response: await this.kb.importReport() };
    }

    @Post('import')
    @HttpCode(HttpStatus.OK)
    async importDictionary() {
        const result = await this.kb.importDictionary();
        return { response: { ...result, title: 'nodeservice' } };
    }
}
