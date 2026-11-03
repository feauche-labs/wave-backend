import {
    Controller,
    Get,
    HttpCode,
    HttpStatus,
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

import { WaveStatsService } from './wave-stats.service';

/** Wave: статистика главной — «Сейчас», «Статистика», «Ёмкость». */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/stats')
export class WaveStatsController {
    constructor(private readonly stats: WaveStatsService) {}

    @Get('now')
    @HttpCode(HttpStatus.OK)
    async now(@Query('period') period?: string) {
        return { response: await this.stats.now(period === '24h' ? '24h' : '1h') };
    }

    @Get('period')
    @HttpCode(HttpStatus.OK)
    async period(@Query('days') days?: string) {
        const value = days === '30' ? 30 : days === '7' ? 7 : 1;
        return { response: await this.stats.stats(value) };
    }

    @Get('capacity')
    @HttpCode(HttpStatus.OK)
    async capacity() {
        return { response: await this.stats.capacity() };
    }
}
