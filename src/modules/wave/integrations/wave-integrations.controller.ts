import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Param,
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
import { WaveDnsService } from './wave-dns.service';
import { WaveIntegrationsService } from './wave-integrations.service';
import {
    isWaveIntegration,
    IWaveIntegrationCredentials,
    TWaveIntegration,
} from './wave-integrations.types';

const providerOf = (raw: string): TWaveIntegration => {
    if (!isWaveIntegration(raw))
        throw new BadRequestException(tl('Unknown integration.', 'Неизвестная интеграция.'));
    return raw;
};

const text = (value: unknown, min: number, max: number): string | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string') throw new BadRequestException('string expected');
    const trimmed = value.trim();
    if (trimmed.length < min || trimmed.length > max)
        throw new BadRequestException(
            tl('The value is too short or too long.', 'Значение слишком короткое или длинное.'),
        );
    return trimmed;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Wave: интеграции — подключение сервисов (ключи хранятся зашифрованными и в браузер не уходят) и DNS-записи:
 * список, замена адреса, автозамена, история. Только для администратора панели: токены API сюда не пускаются.
 */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/integrations')
export class WaveIntegrationsController {
    constructor(
        private readonly integrations: WaveIntegrationsService,
        private readonly dns: WaveDnsService,
    ) {}

    @Get()
    @HttpCode(HttpStatus.OK)
    async list() {
        return { response: { items: await this.integrations.list() } };
    }

    // ── DNS ─────────────────────────────────────────────────────────────────────────
    // Пути DNS — раньше «:provider», иначе «dns» приняли бы за название сервиса.

    @Get('dns')
    @HttpCode(HttpStatus.OK)
    async dnsOverview() {
        return { response: await this.dns.overview() };
    }

    /** Перечитать зоны и записи у сервисов сейчас. */
    @Post('dns/refresh')
    @HttpCode(HttpStatus.OK)
    async dnsRefresh() {
        return { response: await this.dns.overview(true) };
    }

    @Get('dns/history')
    @HttpCode(HttpStatus.OK)
    async dnsHistory(@Query('limit') limit?: string) {
        const value = Number(limit);
        return {
            response: { items: await this.dns.history(Number.isFinite(value) ? value : 100) },
        };
    }

    @Put('dns/auto')
    @HttpCode(HttpStatus.OK)
    async dnsAuto(@Body() body: unknown) {
        const value = (body ?? {}) as { enabled?: unknown; recordId?: unknown };
        const recordId = text(value.recordId, 1, 512);
        if (!recordId || typeof value.enabled !== 'boolean')
            throw new BadRequestException('recordId and enabled expected');
        return { response: await this.dns.setAuto(recordId, value.enabled) };
    }

    /** Заменить адрес записи: адресом ноды или своим — ровно одно из двух. */
    @Post('dns/apply')
    @HttpCode(HttpStatus.OK)
    async dnsApply(@Body() body: unknown, @GetJWTPayload() admin: IJWTAuthPayload) {
        const value = (body ?? {}) as Record<string, unknown>;
        const recordId = text(value.recordId, 1, 512);
        const expected = text(value.expected, 1, 128);
        const nodeUuid = text(value.nodeUuid, 36, 36);
        const address = text(value.address, 2, 64);
        if (!recordId || !expected) throw new BadRequestException('recordId and expected expected');
        if ((nodeUuid === undefined) === (address === undefined))
            throw new BadRequestException(
                tl('Choose a node or enter your own address.', 'Укажите ноду или свой адрес.'),
            );
        if (nodeUuid !== undefined && !UUID.test(nodeUuid))
            throw new BadRequestException('nodeUuid expected');
        return {
            response: await this.dns.apply(
                { recordId, expected, nodeUuid, address },
                'manual',
                admin?.username ?? null,
            ),
        };
    }

    // ── Подключения ─────────────────────────────────────────────────────────────────

    @Post(':provider/connect')
    @HttpCode(HttpStatus.OK)
    async connect(@Param('provider') raw: string, @Body() body: unknown) {
        const value = (body ?? {}) as Record<string, unknown>;
        const credentials: IWaveIntegrationCredentials = {
            apiKey: text(value.apiKey, 8, 4096),
            username: text(value.username, 1, 256),
            password:
                typeof value.password === 'string' && value.password.length
                    ? value.password.slice(0, 4096)
                    : undefined,
        };
        return { response: await this.integrations.connect(providerOf(raw), credentials) };
    }

    @Post(':provider/refresh')
    @HttpCode(HttpStatus.OK)
    async refresh(@Param('provider') raw: string) {
        return { response: await this.integrations.refresh(providerOf(raw)) };
    }

    @Delete(':provider')
    @HttpCode(HttpStatus.OK)
    async disconnect(@Param('provider') raw: string) {
        await this.integrations.disconnect(providerOf(raw));
        return { response: { ok: true } };
    }
}
