import {
    BadRequestException,
    Body,
    Controller,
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

import { PrismaService } from '@common/database/prisma.service';
import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { bsVerdict, IBsRow } from '../integrations/wave-bs.logic';
import { dpiVerdict } from '../integrations/wave-dpi.logic';
import { WaveNodeChecksService } from './wave-node-checks.service';
import { WaveNodeReserveService } from './wave-node-reserve.service';

const ipOf = (body: unknown, key = 'ip'): string => {
    const value = (body as Record<string, unknown> | null)?.[key];
    if (typeof value !== 'string' || !value.trim() || value.length > 64) {
        throw new BadRequestException(`${key} expected`);
    }
    return value;
};

/** Wave: отметка «сервер белого списка», проверки доступности и резервные IP ноды — для окна ноды. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/nodes')
export class WaveNodesController {
    constructor(
        private readonly prisma: PrismaService,
        private readonly reserve: WaveNodeReserveService,
        private readonly checks: WaveNodeChecksService,
    ) {}

    @Get('whitelist')
    @HttpCode(HttpStatus.OK)
    async whitelist() {
        return { response: { uuids: await this.reserve.whitelist() } };
    }

    @Put(':uuid/whitelist')
    @HttpCode(HttpStatus.OK)
    async setWhitelist(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const value = (body as { whitelist?: unknown } | null)?.whitelist;
        if (typeof value !== 'boolean') throw new BadRequestException('whitelist expected');
        return { response: { uuids: await this.reserve.setWhitelist(uuid, value) } };
    }

    /** История проверок адресов ноды — новые сверху, с подробностями по точкам. */
    @Get(':uuid/checks')
    @HttpCode(HttpStatus.OK)
    async checksHistory(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @Query('limit') limit?: string,
    ) {
        const value = Number(limit);
        return {
            response: {
                items: await this.checks.history(uuid, Number.isFinite(value) ? value : 20),
            },
        };
    }

    /**
     * «Последние проверки» в паспорте ноды: Check-Host рабочего адреса (последняя с итогом, иначе последняя попытка),
     * DPI Checker и BS Checker — итог словами и когда.
     */
    @Get(':uuid/latest-checks')
    @HttpCode(HttpStatus.OK)
    async latestChecks(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { address: true },
        });
        const [good, any, dpi, bs] = await Promise.all([
            node ? this.checks.latestGood(uuid, [node.address]) : null,
            node ? this.checks.latest(uuid, [node.address]) : null,
            this.prisma.waveDpiCheck.findFirst({
                where: { nodeUuid: uuid, status: { not: 'cancelled' } },
                orderBy: { createdAt: 'desc' },
            }),
            this.prisma.waveBsRun.findFirst({
                where: { nodeUuid: uuid, status: { not: 'ready' } },
                orderBy: { createdAt: 'desc' },
            }),
        ]);
        const check = node ? (good?.get(node.address) ?? any?.get(node.address) ?? null) : null;
        return {
            response: {
                checkHost: check,
                dpi: dpi
                    ? {
                          id: dpi.checkId,
                          status: dpi.status,
                          mode: dpi.mode,
                          source: dpi.source,
                          createdAt: dpi.createdAt.toISOString(),
                          verdict: dpiVerdict(dpi),
                      }
                    : null,
                bs: bs
                    ? {
                          id: bs.id,
                          status: bs.status,
                          createdAt: bs.createdAt.toISOString(),
                          verdict: bsVerdict(
                              (Array.isArray(bs.rows) ? bs.rows : []) as unknown as IBsRow[],
                          ),
                      }
                    : null,
            },
        };
    }

    /** Проверить рабочий адрес ноды сейчас (до полуминуты) — итог и подробности. */
    @Post(':uuid/checks')
    @HttpCode(HttpStatus.OK)
    async checkNow(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const view = await this.reserve.checkPrimary(uuid);
        const check = view.primaryCheck ? await this.checks.get(view.primaryCheck.uuid) : null;
        return { response: { check, reserve: view } };
    }

    @Get(':uuid/reserve')
    @HttpCode(HttpStatus.OK)
    async get(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.reserve.get(uuid) };
    }

    /** Добавить адрес — сразу с проверкой (до полуминуты). */
    @Post(':uuid/reserve')
    @HttpCode(HttpStatus.OK)
    async add(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.reserve.add(uuid, ipOf(body)) };
    }

    @Post(':uuid/reserve/check')
    @HttpCode(HttpStatus.OK)
    async check(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.reserve.check(uuid, ipOf(body)) };
    }

    @Post(':uuid/reserve/check-primary')
    @HttpCode(HttpStatus.OK)
    async checkPrimary(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.reserve.checkPrimary(uuid) };
    }

    @Post(':uuid/reserve/remove')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.reserve.remove(uuid, ipOf(body)) };
    }

    @Put(':uuid/reserve/order')
    @HttpCode(HttpStatus.OK)
    async order(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return {
            response: await this.reserve.order(uuid, (body as { ips?: unknown } | null)?.ips),
        };
    }

    @Get(':uuid/reserve/plan')
    @HttpCode(HttpStatus.OK)
    async plan(@Param('uuid', ParseUUIDPipe) uuid: string, @Query('to') to?: string) {
        return { response: await this.reserve.plan(uuid, ipOf({ to }, 'to')) };
    }

    @Post(':uuid/reserve/switch')
    @HttpCode(HttpStatus.OK)
    async switchTo(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @Body() body: unknown,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        return {
            response: await this.reserve.switchTo(
                uuid,
                ipOf(body, 'to'),
                { by: 'manual', user: admin.username ?? null },
                // «Всё равно переключить»: проверка показала другой сервер, администратор решил сам.
                { force: (body as { force?: unknown } | null)?.force === true },
            ),
        };
    }
}
