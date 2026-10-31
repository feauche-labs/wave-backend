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
    Put,
    Query,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { tl } from '../wave-language';
import { TWaveBillingStatPeriod, WAVE_BILLING_STAT_PERIODS } from './wave-billing.logic';
import {
    waveBillingArchiveSchema,
    waveBillingExtendSchema,
    waveBillingNoteSchema,
    waveBillingPaymentUpdateSchema,
    waveBillingUpsertSchema,
    waveProviderIconPreviewSchema,
    waveProviderIconRefreshSchema,
} from './wave-billing.schemas';
import { WaveBillingService } from './wave-billing.service';
import { WaveProviderIconsService } from './wave-provider-icons.service';

/** Разбор тела запроса по схеме: ошибка — 400 с понятным текстом. */
function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
    const result = schema.safeParse(body);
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

const tz = (value?: string) => (value && value.length <= 64 ? value : undefined);

/** Wave: биллинг — оплаты, продления, итоги, прогноз, статистика, провайдеры (страница «Биллинг»). */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/billing')
export class WaveBillingController {
    constructor(
        private readonly billing: WaveBillingService,
        private readonly icons: WaveProviderIconsService,
    ) {}

    @Get('items')
    @HttpCode(HttpStatus.OK)
    async list(@Query('archived') archived?: string) {
        return { response: await this.billing.list(archived === '1') };
    }

    @Post('items')
    @HttpCode(HttpStatus.OK)
    async create(@Body() body: unknown) {
        return { response: await this.billing.create(parse(waveBillingUpsertSchema, body)) };
    }

    @Put('items/:id')
    @HttpCode(HttpStatus.OK)
    async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return { response: await this.billing.update(id, parse(waveBillingUpsertSchema, body)) };
    }

    @Delete('items/:id')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('id', ParseUUIDPipe) id: string) {
        await this.billing.remove(id);
        return { response: { ok: true } };
    }

    @Post('items/:id/archive')
    @HttpCode(HttpStatus.OK)
    async archive(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        const { archived } = parse(waveBillingArchiveSchema, body);
        return { response: await this.billing.setArchived(id, archived) };
    }

    @Post('items/:id/extend')
    @HttpCode(HttpStatus.OK)
    async extend(
        @Param('id', ParseUUIDPipe) id: string,
        @Body() body: unknown,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        return {
            response: await this.billing.extend(
                id,
                parse(waveBillingExtendSchema, body),
                admin.username ?? null,
            ),
        };
    }

    @Get('items/:id/payments')
    @HttpCode(HttpStatus.OK)
    async payments(@Param('id', ParseUUIDPipe) id: string) {
        return { response: await this.billing.payments(id) };
    }

    @Patch('payments/:id')
    @HttpCode(HttpStatus.OK)
    async updatePayment(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return {
            response: await this.billing.updatePayment(
                id,
                parse(waveBillingPaymentUpdateSchema, body),
            ),
        };
    }

    /** Отмена продления: только последнее и пока дату не меняли. */
    @Delete('payments/:id')
    @HttpCode(HttpStatus.OK)
    async undo(@Param('id', ParseUUIDPipe) id: string) {
        return { response: { item: await this.billing.undo(id) } };
    }

    @Get('summary')
    @HttpCode(HttpStatus.OK)
    async summary(@Query('tz') timeZone?: string) {
        return { response: await this.billing.summary(tz(timeZone)) };
    }

    @Get('forecast')
    @HttpCode(HttpStatus.OK)
    async forecast(@Query('tz') timeZone?: string) {
        return { response: await this.billing.forecast(tz(timeZone)) };
    }

    @Get('stats')
    @HttpCode(HttpStatus.OK)
    async stats(@Query('period') period?: string, @Query('tz') timeZone?: string) {
        const value = WAVE_BILLING_STAT_PERIODS.includes(period as TWaveBillingStatPeriod)
            ? (period as TWaveBillingStatPeriod)
            : 'month';
        return { response: await this.billing.stats(value, tz(timeZone)) };
    }

    @Get('import')
    @HttpCode(HttpStatus.OK)
    async importAvailable() {
        return { response: await this.billing.importAvailable() };
    }

    @Post('import')
    @HttpCode(HttpStatus.OK)
    async importFromRemna() {
        return { response: await this.billing.importFromRemna() };
    }

    @Get('providers')
    @HttpCode(HttpStatus.OK)
    async providers() {
        return { response: await this.billing.providers() };
    }

    @Get('providers/icons')
    @HttpCode(HttpStatus.OK)
    async providerIcons() {
        return { response: { items: await this.icons.icons() } };
    }

    @Post('providers/icon-preview')
    @HttpCode(HttpStatus.OK)
    async providerIconPreview(@Body() body: unknown) {
        const { siteUrl, iconUrl } = parse(waveProviderIconPreviewSchema, body);
        return { response: await this.icons.preview(siteUrl, iconUrl || null) };
    }

    @Post('providers/:uuid/icon')
    @HttpCode(HttpStatus.OK)
    async providerIcon(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const { iconUrl } = parse(waveProviderIconRefreshSchema, body);
        return {
            response: await this.icons.refresh(
                uuid,
                iconUrl === undefined ? undefined : iconUrl || null,
            ),
        };
    }

    @Put('providers/:uuid/note')
    @HttpCode(HttpStatus.OK)
    async providerNote(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const { note } = parse(waveBillingNoteSchema, body);
        await this.billing.setProviderNote(uuid, note || null);
        return { response: { ok: true } };
    }
}
