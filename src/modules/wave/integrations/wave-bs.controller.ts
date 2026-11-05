import { z } from 'zod';

import {
    BadRequestException,
    Body,
    Controller,
    Get,
    Header,
    HttpCode,
    HttpStatus,
    Param,
    Post,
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
import { WaveBsPointsService } from './wave-bs-points.service';
import { cleanHost, IBsWsExitInput, TBsRentalTarget } from './wave-bs.logic';
import { WaveBsService } from './wave-bs.service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const uuidOf = (value: string, what: string): string => {
    if (!UUID.test(value)) throw new BadRequestException(`${what} expected`);
    return value;
};

const previewSchema = z.object({
    nodeUuid: z.string().regex(UUID).optional(),
    host: z.string().trim().min(3).max(253),
    port: z.number().int().min(1).max(65535),
    operators: z.array(z.string().min(1).max(160)).min(1).max(100),
    tcp: z.boolean(),
    icmp: z.boolean(),
    sniHost: z.string().trim().min(3).max(253).optional(),
});

const rentalSchema = z.object({
    targets: z
        .array(
            z.object({
                host: z.string().trim().min(3).max(253),
                port: z.number().int().min(1).max(65535),
                weight: z.number().int().min(1).max(256).default(1),
                backup: z.boolean().default(false),
            }),
        )
        .min(1)
        .max(5),
});

const wsSchema = z.object({
    exits: z
        .array(
            z.object({
                host: z.string().trim().min(3).max(253),
                port: z.number().int().min(1).max(65535),
                weight: z.number().int().min(1).max(100).default(1),
                max_connections: z.number().int().min(1).max(100_000).nullable().default(null),
                backup: z.boolean().default(false),
                enabled: z.boolean().default(true),
            }),
        )
        .min(1)
        .max(16),
    balancing: z.enum(['weighted', 'sticky']).optional(),
    health_check: z.enum(['fast', 'standard', 'tolerant']).optional(),
});

/** Адреса выходов — публичный IP или домен; номер выхода в тексте — как в окне (с единицы). */
function hostsOf<T extends { host: string }>(rows: T[], label: () => string): T[] {
    return rows.map((row, index) => {
        const host = cleanHost(row.host);
        if (!host)
            throw new BadRequestException(
                tl(
                    `${label()} ${index + 1}: enter a public IP or a domain.`,
                    `${label()} ${index + 1}: укажите публичный IP или домен.`,
                ),
            );
        return { ...row, host };
    });
}

/**
 * Wave: BS Checker — баланс и точки проверки, расчёт цены и платный запуск, история; аренда TCP/UDP и точки
 * WebSocket (правка выходов с подтверждением, проверка точкой, настройки подключения, история точки). Только для
 * администратора панели: токены API сюда не пускаются.
 */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/integrations/bschecker')
export class WaveBsController {
    constructor(
        private readonly bs: WaveBsService,
        private readonly points: WaveBsPointsService,
    ) {}

    // ── Проверка ────────────────────────────────────────────────────────────────────

    @Get()
    @HttpCode(HttpStatus.OK)
    async workspace() {
        return { response: await this.bs.workspace() };
    }

    @Get('history')
    @HttpCode(HttpStatus.OK)
    async history() {
        return { response: { runs: await this.bs.history() } };
    }

    /** Цена до запуска — бесплатно; запустить можно только этот расчёт. */
    @Post('preview')
    @HttpCode(HttpStatus.OK)
    async preview(@Body() body: unknown) {
        const parsed = previewSchema.safeParse(body);
        if (!parsed.success)
            throw new BadRequestException(
                tl(
                    'Check the address, the port and the check points.',
                    'Проверьте адрес, порт и точки проверки.',
                ),
            );
        if (!parsed.data.tcp && !parsed.data.icmp)
            throw new BadRequestException(
                tl(
                    'Choose TCP or ICMP — SNI is checked in addition to them.',
                    'Выберите TCP или ICMP — SNI проверяется в дополнение к ним.',
                ),
            );
        const sniHost = parsed.data.sniHost ? cleanHost(parsed.data.sniHost) : null;
        if (
            parsed.data.sniHost &&
            (!sniHost || sniHost.includes(':') || /^\d+(\.\d+){3}$/.test(sniHost))
        )
            throw new BadRequestException(
                tl('The SNI name must be a domain.', 'Имя для SNI — домен.'),
            );
        return {
            response: await this.bs.preview({ ...parsed.data, sniHost: sniHost ?? undefined }),
        };
    }

    @Get('runs/:id')
    @HttpCode(HttpStatus.OK)
    async run(@Param('id') id: string) {
        return { response: await this.bs.get(uuidOf(id, 'id')) };
    }

    /** Платный запуск рассчитанной проверки; повтор — тем же номером, без второго списания. */
    @Post('runs/:id/execute')
    @HttpCode(HttpStatus.OK)
    async execute(@Param('id') id: string) {
        return { response: await this.bs.execute(uuidOf(id, 'id')) };
    }

    @Get('nodes/:uuid/connections')
    @HttpCode(HttpStatus.OK)
    async connections(@Param('uuid') uuid: string) {
        return { response: await this.bs.connections(uuidOf(uuid, 'uuid')) };
    }

    // ── Точки ───────────────────────────────────────────────────────────────────────

    @Get('points')
    @HttpCode(HttpStatus.OK)
    async pointList() {
        return { response: await this.points.points() };
    }

    @Get('rentals/:id')
    @HttpCode(HttpStatus.OK)
    async rental(@Param('id') id: string) {
        return { response: await this.points.rental(id) };
    }

    @Post('rentals/:id/changes')
    @HttpCode(HttpStatus.OK)
    async rentalChange(
        @Param('id') id: string,
        @Body() body: unknown,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        const parsed = rentalSchema.safeParse(body);
        if (!parsed.success)
            throw new BadRequestException(
                tl(
                    'Check the exits: address, port 1–65,535, weight 1–256, up to 5 addresses.',
                    'Проверьте выходы: адрес, порт 1–65 535, вес 1–256, до 5 адресов.',
                ),
            );
        const targets: TBsRentalTarget[] = hostsOf(parsed.data.targets, () => tl('Exit', 'Выход'));
        return {
            response: await this.points.prepare('rental', id, { targets }, admin?.username ?? null),
        };
    }

    /** «Проверить с точки»: доступны ли сохранённые выходы с сервера аренды. Бесплатно, раз в 20 секунд. */
    @Post('rentals/:id/check')
    @HttpCode(HttpStatus.OK)
    async rentalCheck(@Param('id') id: string) {
        return { response: await this.points.check(id) };
    }

    @Get('rentals/:id/check/:checkId')
    @HttpCode(HttpStatus.OK)
    async rentalCheckResult(@Param('id') id: string, @Param('checkId') checkId: string) {
        return { response: await this.points.checkResult(id, checkId) };
    }

    @Get('rentals/:id/history')
    @HttpCode(HttpStatus.OK)
    async rentalHistory(@Param('id') id: string) {
        return { response: { items: await this.points.history('rental', id) } };
    }

    @Get('ws/:id')
    @HttpCode(HttpStatus.OK)
    async ws(@Param('id') id: string) {
        return { response: await this.points.ws(id) };
    }

    /** Настройки подключения — секреты: без кэша, просмотр записывается. */
    @Get('ws/:id/connect')
    @Header('Cache-Control', 'no-store')
    @HttpCode(HttpStatus.OK)
    async wsConnect(@Param('id') id: string, @GetJWTPayload() admin: IJWTAuthPayload) {
        return { response: await this.points.connect(id, admin?.username ?? null) };
    }

    @Post('ws/:id/changes')
    @HttpCode(HttpStatus.OK)
    async wsChange(
        @Param('id') id: string,
        @Body() body: unknown,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        const parsed = wsSchema.safeParse(body);
        if (!parsed.success)
            throw new BadRequestException(
                tl(
                    'Check the servers: address, port 1–65,535, weight 1–100, limit 1–100,000 or empty, up to 16 servers.',
                    'Проверьте серверы: адрес, порт 1–65 535, вес 1–100, лимит 1–100 000 или пусто, до 16 серверов.',
                ),
            );
        const exits: IBsWsExitInput[] = hostsOf(parsed.data.exits, () => tl('Server', 'Сервер'));
        return {
            response: await this.points.prepare(
                'ws',
                id,
                {
                    exits,
                    balancing: parsed.data.balancing,
                    health_check: parsed.data.health_check,
                },
                admin?.username ?? null,
            ),
        };
    }

    /** Итог проверки серверов точкой после изменения (с панели порт ноды не проверить). */
    @Post('ws/:id/verify')
    @HttpCode(HttpStatus.OK)
    async wsVerify(@Param('id') id: string, @Body() body: unknown) {
        const changeId = (body as { changeId?: unknown } | null)?.changeId;
        return {
            response: await this.points.verify(
                id,
                typeof changeId === 'string' && UUID.test(changeId) ? changeId : null,
            ),
        };
    }

    @Get('ws/:id/history')
    @HttpCode(HttpStatus.OK)
    async wsHistory(@Param('id') id: string) {
        return { response: { items: await this.points.history('ws', id) } };
    }

    /** Отправить подтверждённое изменение выходов (аренда или WebSocket). */
    @Post('changes/:id/execute')
    @HttpCode(HttpStatus.OK)
    async changeExecute(@Param('id') id: string, @GetJWTPayload() admin: IJWTAuthPayload) {
        return {
            response: await this.points.execute(uuidOf(id, 'id'), admin?.username ?? null),
        };
    }
}
