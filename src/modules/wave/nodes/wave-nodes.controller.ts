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

import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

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

    /** «Переключать само»: при блокировке из России — на первый отвечающий резервный адрес, не чаще раза в сутки. */
    @Put(':uuid/reserve/auto')
    @HttpCode(HttpStatus.OK)
    async setAuto(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        const value = (body as { auto?: unknown } | null)?.auto;
        if (typeof value !== 'boolean') throw new BadRequestException('auto expected');
        return { response: await this.reserve.setAuto(uuid, value) };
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
            response: await this.reserve.switchTo(uuid, ipOf(body, 'to'), {
                by: 'manual',
                user: admin.username ?? null,
            }),
        };
    }
}
