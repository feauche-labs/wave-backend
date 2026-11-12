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

import { WaveResponseHeadersService } from './wave-response-headers.service';

/** Wave: выключенные заголовки ответа подписки. Только для администратора панели. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/subscription/response-headers')
export class WaveResponseHeadersController {
    constructor(private readonly service: WaveResponseHeadersService) {}

    @Get('disabled')
    @HttpCode(HttpStatus.OK)
    async getDisabled() {
        return { response: { headers: await this.service.getDisabled() } };
    }

    @Put('disabled')
    @HttpCode(HttpStatus.OK)
    async saveDisabled(@Body() body: unknown) {
        return { response: { headers: await this.service.saveDisabled(body) } };
    }
}
