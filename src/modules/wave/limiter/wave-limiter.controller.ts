import { Request } from 'express';

import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Headers,
    HttpCode,
    Param,
    Post,
    Put,
    Req,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { isLimiterLoopback } from '@common/middlewares/proxy-check.middleware';
import { ROLE } from '@libs/contracts/constants';

import { WaveLimiterRunnerService } from './wave-limiter-runner.service';
import { WaveLimiterStoreService } from './wave-limiter-store.service';
import { WaveLimiterService } from './wave-limiter.service';

/** Wave: страница Limiter — события, действия, исключения, настройки и доступы. Только администратор. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/limiter')
export class WaveLimiterController {
    constructor(
        private readonly limiter: WaveLimiterService,
        private readonly store: WaveLimiterStoreService,
        private readonly runner: WaveLimiterRunnerService,
    ) {}

    @Get('status')
    public status() {
        return { response: this.runner.status() };
    }

    @Get('settings')
    public async settings() {
        return { response: await this.limiter.settings() };
    }

    @Put('settings')
    public async update(@Body() body: unknown) {
        return { response: await this.limiter.update(body) };
    }

    @Get('settings/runtime')
    public async runtimeSettings() {
        return { response: await this.limiter.runtimeSettings() };
    }

    @Post('settings/reset')
    @HttpCode(200)
    public async reset(@Body() body: unknown) {
        return { response: await this.limiter.resetSetting(body) };
    }

    @Get('events')
    public async events() {
        return { response: await this.limiter.events() };
    }

    @Get('summary')
    public async summary() {
        return { response: await this.limiter.summary() };
    }

    @Get('actions')
    public async actions() {
        return { response: await this.limiter.actions() };
    }

    @Get('ignored')
    public async ignored() {
        return { response: await this.limiter.ignored() };
    }

    @Post('users/:id/actions')
    @HttpCode(200)
    public async action(@Param('id') id: string, @Body() body: unknown) {
        return { response: await this.limiter.action(id, body) };
    }

    @Get('credentials')
    public async credentials() {
        return { response: await this.store.credentialsStatus() };
    }

    @Put('credentials')
    public async saveCredentials(@Body() body: unknown) {
        return { response: await this.store.saveCredentials(body) };
    }

    @Delete('credentials')
    public async removeCredentials() {
        return { response: await this.store.removeCredentials() };
    }
}

/**
 * Wave: подписанные события от движка Limiter (по адресу внутри контейнера). Тело приходит как есть
 * (express.raw в http-pipeline) — подпись считается по точным байтам.
 */
@ApiExcludeController()
@Controller('wave/limiter/webhook')
export class WaveLimiterWebhookController {
    constructor(private readonly limiter: WaveLimiterService) {}

    @Post()
    @HttpCode(200)
    public async receive(
        @Req() request: Request,
        @Headers('x-timestamp') timestamp: string | undefined,
        @Headers('x-signature-v2') signature: string | undefined,
    ) {
        const raw: unknown = request.body;
        if (!isLimiterLoopback(request) || !Buffer.isBuffer(raw) || !timestamp || !signature)
            throw new BadRequestException('Signed webhook with raw JSON body required');
        return { response: await this.limiter.recordWebhook(raw, signature, timestamp) };
    }
}
