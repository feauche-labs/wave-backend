import { Injectable, Logger } from '@nestjs/common';

import { RawCacheService } from '@common/raw-cache';
import { fail, ok, TResult } from '@common/types';
import { CACHE_KEYS, ERRORS } from '@libs/contracts/constants';

import { UpdateRemnawaveSettingsBodyDto } from './dto';
import { RemnawaveSettingsEntity } from './entities';
import { RemnawaveSettingsRepository } from './repositories/remnawave-settings.repository';

@Injectable()
export class RemnawaveSettingsService {
    private readonly logger = new Logger(RemnawaveSettingsService.name);
    constructor(
        private readonly remnawaveSettingsRepository: RemnawaveSettingsRepository,
        private readonly rawCacheService: RawCacheService,
    ) {}

    public async getSettingsFromController(): Promise<TResult<RemnawaveSettingsEntity>> {
        try {
            const settings = await this.getSettings();

            return ok(settings);
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.GET_REMNAWAVE_SETTINGS_ERROR);
        }
    }

    public async updateSettingsFromController(
        body: UpdateRemnawaveSettingsBodyDto,
    ): Promise<TResult<RemnawaveSettingsEntity>> {
        try {
            const settings = await this.remnawaveSettingsRepository.getSettings();

            const mergeSettings = new RemnawaveSettingsEntity({
                ...settings,
                ...body,
            });

            const validationResult = await this.validateSettings(mergeSettings);

            if (!validationResult.valid) {
                return fail(
                    ERRORS.VALIDATE_REMNAWAVE_SETTINGS_ERROR.withMessage(validationResult.error!),
                );
            }

            await this.remnawaveSettingsRepository.update({
                ...body,
            });

            await this.rawCacheService.del(CACHE_KEYS.REMNAWAVE_SETTINGS);

            return await this.getSettingsFromController();
        } catch (error) {
            this.logger.error(error);
            return fail(ERRORS.UPDATE_REMNAWAVE_SETTINGS_ERROR);
        }
    }

    private async getSettings(): Promise<RemnawaveSettingsEntity> {
        return await this.remnawaveSettingsRepository.getSettings();
    }

    private async validateSettings(settings: RemnawaveSettingsEntity): Promise<{
        valid: boolean;
        error?: string;
    }> {
        try {
            // Test 1: At least one authentication method must be enabled
            // Wave: из OAuth2 остался только Telegram.
            if (
                !settings.passkeySettings.enabled &&
                !settings.oauth2Settings.telegram.enabled &&
                !settings.passwordSettings.enabled
            ) {
                return {
                    valid: false,
                    error: 'At least one authentication method must be enabled',
                };
            }

            // Test 2: If passkey is enabled, rpId and origin must be set
            if (
                settings.passkeySettings.enabled &&
                (!settings.passkeySettings.rpId || !settings.passkeySettings.origin)
            ) {
                return {
                    valid: false,
                    error: '[Passkey] RP ID and origin must be set in order to use passkey authentication.',
                };
            }

            // Test 11: Telegram OAuth2 must have client ID, client secret and frontend domain
            if (settings.oauth2Settings.telegram.enabled) {
                if (
                    !settings.oauth2Settings.telegram.clientId ||
                    !settings.oauth2Settings.telegram.clientSecret ||
                    !settings.oauth2Settings.telegram.frontendDomain
                ) {
                    return {
                        valid: false,
                        error: `[Telegram OAuth2] Client ID, client secret and frontend domain must be set in order to use Telegram OAuth2 authentication.`,
                    };
                }

                if (settings.oauth2Settings.telegram.allowedIds.length === 0) {
                    return {
                        valid: false,
                        error: `[Telegram OAuth2] At least one admin ID must be set in order to use Telegram OAuth2 authentication.`,
                    };
                }
            }

            return {
                valid: true,
            };
        } catch (error) {
            this.logger.error(error);
            return {
                valid: false,
                error: error instanceof Error ? error.message : 'An unknown error occurred',
            };
        }
    }
}
