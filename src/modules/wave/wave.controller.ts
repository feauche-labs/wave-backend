import {
    BadRequestException,
    Body,
    Controller,
    Get,
    HttpCode,
    HttpStatus,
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

import { WaveAuditService } from './audit/wave-audit.service';
import { TWaveEnvKey } from './wave-env';
import { IWaveEnvItem, WaveEnvService } from './wave-env.service';
import { WAVE_LANGUAGES, WaveLanguage } from './wave-language';
import { WaveSettingsService } from './wave-settings.service';
import { WaveSetupService } from './wave-setup.service';
import { WaveAbout, WaveService } from './wave.service';

/** Wave: окно версии в шапке, язык панели и настройки из .env на странице настроек. Только администратор. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave')
export class WaveController {
    constructor(
        private readonly waveService: WaveService,
        private readonly waveSettings: WaveSettingsService,
        private readonly waveEnv: WaveEnvService,
        private readonly waveAudit: WaveAuditService,
        private readonly waveSetup: WaveSetupService,
    ) {}

    @Get('about')
    @HttpCode(HttpStatus.OK)
    async getAbout(): Promise<{ response: WaveAbout }> {
        return { response: await this.waveService.getAbout() };
    }

    /** Язык панели — для того, что сервер пишет сам (Telegram-уведомления). Ставит интерфейс при смене языка. */
    @Put('settings/language')
    @HttpCode(HttpStatus.OK)
    async setLanguage(
        @Body() body: { language?: unknown },
    ): Promise<{ response: { language: WaveLanguage } }> {
        const language = body?.language;
        if (typeof language !== 'string' || !WAVE_LANGUAGES.includes(language as WaveLanguage)) {
            throw new BadRequestException('language must be en or ru');
        }
        return {
            response: { language: await this.waveSettings.setLanguage(language as WaveLanguage) },
        };
    }

    /** Настройки, которые раньше были только в .env: значение, откуда взято (панель или .env). */
    @Get('settings/env')
    @HttpCode(HttpStatus.OK)
    async getEnv(): Promise<{ response: { items: Record<TWaveEnvKey, IWaveEnvItem> } }> {
        return { response: { items: await this.waveEnv.list() } };
    }

    /** Сохранить и применить: все процессы панели перезапускаются (пара секунд). */
    @Put('settings/env')
    @HttpCode(HttpStatus.OK)
    async saveEnv(
        @Body() body: { values?: Record<string, unknown> },
    ): Promise<{ response: { restarting: boolean } }> {
        await this.waveEnv.save(body?.values ?? {});
        return { response: { restarting: true } };
    }

    @Post('settings/telegram/test')
    @HttpCode(HttpStatus.OK)
    async testTelegram(
        @Body()
        body: { chat?: unknown; proxy?: unknown; rich?: unknown; token?: unknown; topic?: unknown },
    ): Promise<{ response: { sent: boolean } }> {
        await this.waveEnv.sendTelegramTest(body ?? {});
        return { response: { sent: true } };
    }

    @Post('settings/webhook/test')
    @HttpCode(HttpStatus.OK)
    async testWebhook(
        @Body() body: { secret?: unknown; url?: unknown },
    ): Promise<{ response: { sent: boolean } }> {
        await this.waveEnv.sendWebhookTest(body ?? {});
        return { response: { sent: true } };
    }

    /** Журнал действий: период (today | 7d | 30d | 90d), кто, поиск, «показать ещё» по before. */
    @Get('audit')
    @HttpCode(HttpStatus.OK)
    async getAudit(@Query() query: Record<string, string | undefined>) {
        const int = (value: string | undefined) =>
            value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined;
        return {
            response: await this.waveAudit.table({
                period: query.period,
                section: query.section,
                actor: query.actor,
                action: query.action,
                target: query.target?.slice(0, 100),
                ip: query.ip?.slice(0, 64),
                result: query.result,
                start: int(query.start),
                size: int(query.size),
            }),
        };
    }

    /** Первая настройка пройдена? — чтобы окно не всплывало на каждом устройстве. */
    @Get('setup')
    @HttpCode(HttpStatus.OK)
    async getSetup(): Promise<{ response: { done: boolean } }> {
        return { response: { done: await this.waveSetup.isDone() } };
    }

    @Put('setup/done')
    @HttpCode(HttpStatus.OK)
    async setupDone(): Promise<{ response: { done: boolean } }> {
        await this.waveSetup.markDone();
        return { response: { done: true } };
    }

    /** Смена логина и пароля администратора — только вошедший администратор, с текущим паролем. */
    @Put('admin/credentials')
    @HttpCode(HttpStatus.OK)
    async changeCredentials(
        @Body() body: { currentPassword?: unknown; newPassword?: unknown; username?: unknown },
        @GetJWTPayload() user: IJWTAuthPayload,
    ): Promise<{ response: { usernameChanged: boolean } }> {
        if (user?.role !== ROLE.ADMIN || !user.uuid) {
            throw new BadRequestException('Only the administrator can change the login');
        }
        return { response: await this.waveSetup.changeCredentials(user.uuid, body ?? {}) };
    }
}
