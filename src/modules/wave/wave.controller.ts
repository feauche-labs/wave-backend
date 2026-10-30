import {
    BadRequestException,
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

import { WAVE_LANGUAGES, WaveLanguage } from './wave-language';
import { WaveSettingsService } from './wave-settings.service';
import { WaveAbout, WaveService } from './wave.service';

/** Wave: окно версии в шапке (наша версия и Remnawave) и язык панели. Только администратор. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave')
export class WaveController {
    constructor(
        private readonly waveService: WaveService,
        private readonly waveSettings: WaveSettingsService,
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
        return { response: { language: await this.waveSettings.setLanguage(language as WaveLanguage) } };
    }
}
