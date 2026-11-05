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
import { DPI_LOCATIONS, isDpiLocation, TDpiLocation } from './wave-dpi.logic';
import { IDpiRunBody, WaveDpiService } from './wave-dpi.service';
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

const uuidOf = (value: unknown, name: string): string => {
    if (typeof value !== 'string' || !UUID.test(value))
        throw new BadRequestException(`${name} expected`);
    return value;
};

const idsOf = (value: unknown, max: number): number[] => {
    if (!Array.isArray(value) || value.length > max) throw new BadRequestException('ids expected');
    const ids = value.map(Number);
    if (ids.some((id) => !Number.isInteger(id) || id <= 0))
        throw new BadRequestException('ids expected');
    return ids;
};

const locationOf = (value: unknown): TDpiLocation | undefined => {
    if (value === undefined || value === null || value === '') return undefined;
    if (!isDpiLocation(value))
        throw new BadRequestException(`location: ${DPI_LOCATIONS.join(', ')}`);
    return value;
};

/** Тело запуска и оценки DPI: нода, режим, ключ (для VLESS), точки, страна. */
const runOf = (body: unknown): IDpiRunBody => {
    const value = (body ?? {}) as Record<string, unknown>;
    if (value.mode !== 'ip' && value.mode !== 'vpn')
        throw new BadRequestException('mode: ip or vpn');
    const key = text(value.key, 1, 8192);
    return {
        nodeUuid: uuidOf(value.nodeUuid, 'nodeUuid'),
        mode: value.mode,
        ...(key ? { key } : {}),
        popIds: idsOf(value.popIds ?? [], 100),
        location: locationOf(value.location),
    };
};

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
        private readonly dpi: WaveDpiService,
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

    // ── DPI Checker ─────────────────────────────────────────────────────────────────

    @Get('dpi')
    @HttpCode(HttpStatus.OK)
    async dpiOverview() {
        return { response: await this.dpi.overview() };
    }

    @Get('dpi/checks/:id')
    @HttpCode(HttpStatus.OK)
    async dpiDetail(@Param('id') id: string) {
        return { response: await this.dpi.detail(id) };
    }

    /** Сколько спишут — бесплатно, до запуска. */
    @Post('dpi/estimate')
    @HttpCode(HttpStatus.OK)
    async dpiEstimate(@Body() body: unknown) {
        return { response: await this.dpi.estimate(runOf(body)) };
    }

    @Post('dpi/checks')
    @HttpCode(HttpStatus.OK)
    async dpiStart(@Body() body: unknown) {
        const requestId = uuidOf((body as { requestId?: unknown } | null)?.requestId, 'requestId');
        return { response: await this.dpi.start(runOf(body), 'manual', requestId) };
    }

    @Post('dpi/checks/:id/cancel')
    @HttpCode(HttpStatus.OK)
    async dpiCancel(@Param('id') id: string) {
        return { response: await this.dpi.cancel(id) };
    }

    @Get('dpi/pops')
    @HttpCode(HttpStatus.OK)
    async dpiPops(@Query('location') location?: string) {
        return { response: await this.dpi.pops(locationOf(location) ?? 'russia') };
    }

    @Get('dpi/key-user')
    @HttpCode(HttpStatus.OK)
    async dpiKeyUser() {
        return { response: await this.dpi.keyUser() };
    }

    @Put('dpi/key-user')
    @HttpCode(HttpStatus.OK)
    async dpiSetKeyUser(@Body() body: unknown) {
        const value = (body as { username?: unknown } | null)?.username;
        const username = value === null || value === '' ? null : text(value, 1, 64);
        return { response: await this.dpi.setKeyUser(username ?? null) };
    }

    @Get('dpi/key/:node')
    @HttpCode(HttpStatus.OK)
    async dpiKeyPreview(@Param('node') node: string) {
        return { response: await this.dpi.keyPreview(uuidOf(node, 'node')) };
    }

    @Get('dpi/tools/rkn/:node')
    @HttpCode(HttpStatus.OK)
    async dpiRkn(@Param('node') node: string) {
        return { response: await this.dpi.rkn(uuidOf(node, 'node')) };
    }

    @Get('dpi/tools/noisy/quota')
    @HttpCode(HttpStatus.OK)
    async dpiNoisyQuota() {
        return { response: await this.dpi.noisyQuota() };
    }

    @Post('dpi/tools/noisy')
    @HttpCode(HttpStatus.OK)
    async dpiNoisyStart(@Body() body: unknown) {
        return {
            response: await this.dpi.noisyStart(
                uuidOf((body as { nodeUuid?: unknown } | null)?.nodeUuid, 'nodeUuid'),
            ),
        };
    }

    @Get('dpi/tools/noisy/:id')
    @HttpCode(HttpStatus.OK)
    async dpiNoisy(@Param('id') id: string) {
        return { response: await this.dpi.noisy(id) };
    }

    @Post('dpi/tools/probe')
    @HttpCode(HttpStatus.OK)
    async dpiProbeStart(@Body() body: unknown) {
        const value = (body ?? {}) as Record<string, unknown>;
        return {
            response: await this.dpi.probeStart(
                uuidOf(value.nodeUuid, 'nodeUuid'),
                uuidOf(value.requestId, 'requestId'),
            ),
        };
    }

    @Get('dpi/tools/probe/:id')
    @HttpCode(HttpStatus.OK)
    async dpiProbe(@Param('id') id: string) {
        return { response: await this.dpi.probe(id) };
    }

    /** Расписание: раз в 15 минут … неделю, только по IP в России. */
    @Put('dpi/schedule')
    @HttpCode(HttpStatus.OK)
    async dpiSchedule(@Body() body: unknown) {
        const value = (body ?? {}) as Record<string, unknown>;
        const minutes = Number(value.minutes);
        if (
            typeof value.enabled !== 'boolean' ||
            !Number.isInteger(minutes) ||
            minutes < 15 ||
            minutes > 10_080
        )
            throw new BadRequestException(
                tl(
                    'The schedule runs from every 15 minutes to once a week.',
                    'Расписание — от раза в 15 минут до раза в неделю.',
                ),
            );
        if (!Array.isArray(value.nodes) || value.nodes.length > 100)
            throw new BadRequestException('nodes expected');
        return {
            response: await this.dpi.setSchedule({
                enabled: value.enabled,
                minutes,
                nodes: value.nodes.map((node) => uuidOf(node, 'nodes')),
                pops: idsOf(value.pops ?? [], 100),
            }),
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
        const provider = providerOf(raw);
        await this.integrations.disconnect(provider);
        // Отключили DPI Checker — расписание останавливается, как обещает окно подтверждения.
        if (provider === 'dpi') await this.dpi.stopSchedule();
        return { response: { ok: true } };
    }
}
