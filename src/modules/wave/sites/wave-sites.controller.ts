import {
    Body,
    Controller,
    Get,
    HttpCode,
    HttpStatus,
    Put,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import { WaveSitesService } from './wave-sites.service';

/** Wave: свои сайты — до пяти ссылок со значками. Только для администратора панели. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/sites')
export class WaveSitesController {
    constructor(private readonly sites: WaveSitesService) {}

    @Get()
    @HttpCode(HttpStatus.OK)
    async list() {
        return { response: { items: await this.sites.list() } };
    }

    @Put()
    @HttpCode(HttpStatus.OK)
    async save(@Body() body: unknown) {
        return { response: { items: await this.sites.save(body) } };
    }
}
