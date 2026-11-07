import {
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

import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { WaveScenariosService } from './wave-scenarios.service';

const int = (value?: string) => (value && /^\d+$/.test(value) ? Number(value) : undefined);

/** Wave: сценарии — таблица «событие × шаг», свои правила нод, журнал попыток, «Вернуть сейчас». */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/scenarios')
export class WaveScenariosController {
    constructor(private readonly scenarios: WaveScenariosService) {}

    @Get()
    @HttpCode(HttpStatus.OK)
    async overview() {
        return { response: await this.scenarios.overview() };
    }

    /** Таблица и настройки шагов применяются сразу, без перезапуска панели. */
    @Put()
    @HttpCode(HttpStatus.OK)
    async save(@Body() body: unknown) {
        return { response: await this.scenarios.save(body) };
    }

    @Get('runs')
    @HttpCode(HttpStatus.OK)
    async runs(
        @Query('node') node?: string,
        @Query('start') start?: string,
        @Query('size') size?: string,
    ) {
        return {
            response: await this.scenarios.list({
                node: node && /^[0-9a-f-]{36}$/i.test(node) ? node : undefined,
                start: int(start),
                size: int(size),
            }),
        };
    }

    @Post('runs/:uuid/restore')
    @HttpCode(HttpStatus.OK)
    async restore(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        return { response: await this.scenarios.restoreNow(uuid, admin.username ?? 'admin') };
    }

    @Get('nodes/:uuid')
    @HttpCode(HttpStatus.OK)
    async node(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.scenarios.node(uuid) };
    }

    /** Свои правила ноды целиком: строки, которых нет, — «как у всех»; name: null — имя как у всех. */
    @Put('nodes/:uuid')
    @HttpCode(HttpStatus.OK)
    async saveNode(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        return { response: await this.scenarios.saveNode(uuid, body) };
    }

    @Delete('nodes/:uuid')
    @HttpCode(HttpStatus.OK)
    async removeNode(@Param('uuid', ParseUUIDPipe) uuid: string) {
        return { response: await this.scenarios.removeNode(uuid) };
    }
}
