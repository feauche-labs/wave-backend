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
    Patch,
    Post,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { tl } from '../wave-language';
import { DOMAINS_LIMIT } from './wave-domains.logic';
import { WaveDomainsService } from './wave-domains.service';

const port = z.number().int().min(1).max(65_535);

const addSchema = z.object({
    text: z.string().max(20_000).optional(),
    items: z
        .array(
            z.object({
                name: z.string().min(1).max(300),
                port: port.optional(),
                serverAddress: z.string().max(300).nullable().optional(),
                source: z.string().max(20).optional(),
            }),
        )
        .max(DOMAINS_LIMIT)
        .optional(),
});

const updateSchema = z.object({
    port: port.optional(),
    serverAddress: z.string().max(300).nullable().optional(),
});

const checkSchema = z.object({ uuids: z.array(z.string().uuid()).max(DOMAINS_LIMIT).optional() });

/** Разбор тела запроса по схеме: ошибка — 400 с понятным текстом. */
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

/** Wave: «Интеграции → Домены» — сроки сертификатов и самих доменов. Только для администратора панели. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/integrations/domains')
export class WaveDomainsController {
    constructor(private readonly domains: WaveDomainsService) {}

    @Get()
    @HttpCode(HttpStatus.OK)
    async overview() {
        return { response: await this.domains.overview() };
    }

    @Get('candidates')
    @HttpCode(HttpStatus.OK)
    async candidates() {
        return { response: { groups: await this.domains.candidates() } };
    }

    @Get(':uuid/history')
    @HttpCode(HttpStatus.OK)
    async history(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: { events: await this.domains.history(uuid) } };
    }

    @Post()
    @HttpCode(HttpStatus.OK)
    async add(@Body() body: unknown) {
        return { response: await this.domains.add(parse(addSchema, body)) };
    }

    /** «Проверить сейчас» и «Проверить все» — в журнал действий не пишется. */
    @Post('check')
    @HttpCode(HttpStatus.OK)
    async check(@Body() body: unknown) {
        return { response: await this.domains.check(parse(checkSchema, body).uuids) };
    }

    @Patch(':uuid')
    @HttpCode(HttpStatus.OK)
    async update(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.domains.update(uuid, parse(updateSchema, body)) };
    }

    @Delete(':uuid')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('uuid', ParseUUIDPipe) uuid: string) {
        await this.domains.remove(uuid);
        return { response: { removed: true } };
    }
}
