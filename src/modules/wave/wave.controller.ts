import { Controller, Get, HttpCode, HttpStatus, UseFilters, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { WaveAbout, WaveService } from './wave.service';

/** Окно версии в шапке панели: наша версия, вышла ли новая и что у Remnawave. Только администратор. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave')
export class WaveController {
    constructor(private readonly waveService: WaveService) {}

    @Get('about')
    @HttpCode(HttpStatus.OK)
    async getAbout(): Promise<{ response: WaveAbout }> {
        return { response: await this.waveService.getAbout() };
    }
}
