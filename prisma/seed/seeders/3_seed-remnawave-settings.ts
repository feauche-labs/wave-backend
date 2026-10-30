import { PrismaClient, RemnawaveSettings } from '@prisma/client';
import consola from 'consola';
import z from 'zod';

import {
    Oauth2SettingsSchema,
    PasskeySettingsSchema,
    TBrandingSettings,
    TOauth2Settings,
    TPasswordAuthSettings,
    TRemnawavePasskeySettings,
} from '@libs/contracts/models';

import { RemnawaveSettingsEntity } from '@modules/remnawave-settings/entities';

export async function seedRemnawaveSettings(prisma: PrismaClient) {
    const DEFAULT_PASSKEY_SETTINGS: TRemnawavePasskeySettings = {
        enabled: false,
        rpId: null,
        origin: null,
    };

    // Wave: из OAuth2 остался только Telegram; при запуске старые GitHub/PocketID/Yandex/Keycloak/Generic
    // стираются из базы (разбор по схеме отбрасывает лишние ключи).
    const DEFAULT_OAUTH2_SETTINGS: TOauth2Settings = {
        telegram: {
            enabled: false,
            clientId: null,
            clientSecret: null,
            allowedIds: [],
            frontendDomain: null,
        },
    };

    const DEFAULT_PASSWORD_AUTH_SETTINGS: TPasswordAuthSettings = {
        enabled: true,
    };

    const settingsMapping = {
        passkeySettings: DEFAULT_PASSKEY_SETTINGS,
        oauth2Settings: DEFAULT_OAUTH2_SETTINGS,
        passwordSettings: DEFAULT_PASSWORD_AUTH_SETTINGS,
    };

    const DEFAULT_BRANDING_SETTINGS: TBrandingSettings = {
        title: null,
        logoUrl: null,
    };

    const existingConfig = await prisma.remnawaveSettings.findFirst();
    if (existingConfig) {
        for (const [key, value] of Object.entries(settingsMapping)) {
            if (existingConfig[key as keyof RemnawaveSettings] === null) {
                await prisma.remnawaveSettings.update({
                    where: { id: existingConfig.id },
                    data: { [key]: value },
                });
            } else {
                if (key === 'oauth2Settings') {
                    const oauthSchemaParseResult = Oauth2SettingsSchema.safeParse(
                        existingConfig.oauth2Settings,
                    );

                    if (oauthSchemaParseResult.success) {
                        await prisma.remnawaveSettings.update({
                            where: { id: existingConfig.id },
                            data: { [key]: oauthSchemaParseResult.data },
                        });
                    } else {
                        const storedOauth2Settings = (existingConfig.oauth2Settings ?? {}) as Record<
                            string,
                            unknown
                        >;
                        const salvagedOauth2Settings: Record<string, unknown> = {};

                        for (const provider of Object.keys(Oauth2SettingsSchema.shape) as Array<
                            keyof TOauth2Settings
                        >) {
                            const providerParseResult = Oauth2SettingsSchema.shape[
                                provider
                            ].safeParse(storedOauth2Settings[provider]);

                            if (providerParseResult.success) {
                                salvagedOauth2Settings[provider] = providerParseResult.data;
                            } else {
                                consola.warn(
                                    `oauth2Settings.${provider} is not valid, disabling it and falling back to defaults:\n${z.prettifyError(
                                        providerParseResult.error,
                                    )}`,
                                );
                                salvagedOauth2Settings[provider] =
                                    DEFAULT_OAUTH2_SETTINGS[provider];
                            }
                        }

                        await prisma.remnawaveSettings.update({
                            where: { id: existingConfig.id },
                            data: { [key]: salvagedOauth2Settings as TOauth2Settings },
                        });
                        consola.success(
                            'oauth2Settings migrated, invalid providers were reset to defaults',
                        );
                    }
                }

                if (key === 'passkeySettings') {
                    if (!PasskeySettingsSchema.safeParse(existingConfig.passkeySettings).success) {
                        consola.warn(`${key} is not valid! Falling back to default...`);
                        await prisma.remnawaveSettings.update({
                            where: { id: existingConfig.id },
                            data: { [key]: DEFAULT_PASSKEY_SETTINGS },
                        });
                        consola.success(`${key} updated to default`);
                        consola.info('Enabling password authentication...');
                        await prisma.remnawaveSettings.update({
                            where: { id: existingConfig.id },
                            data: { passwordSettings: DEFAULT_PASSWORD_AUTH_SETTINGS },
                        });
                        consola.success('Password authentication enabled');
                        continue;
                    }
                }
            }
        }
    }

    if (!existingConfig) {
        const defaultRemnawaveSettings = new RemnawaveSettingsEntity({
            passkeySettings: DEFAULT_PASSKEY_SETTINGS,
            oauth2Settings: DEFAULT_OAUTH2_SETTINGS,
            passwordSettings: DEFAULT_PASSWORD_AUTH_SETTINGS,
            brandingSettings: DEFAULT_BRANDING_SETTINGS,
        });

        await prisma.remnawaveSettings.create({
            data: defaultRemnawaveSettings,
        });

        consola.success('Remnawave settings seeded');

        return;
    }

    // Wave: если вход был только через убранных провайдеров OAuth2 — не запираем владельца, включаем пароль.
    const current = await prisma.remnawaveSettings.findFirst();
    if (current) {
        const isEnabled = (value: unknown) =>
            !!value && typeof value === 'object' && (value as { enabled?: unknown }).enabled === true;
        const telegram = (current.oauth2Settings as Record<string, unknown> | null)?.telegram;
        if (
            !isEnabled(current.passwordSettings) &&
            !isEnabled(current.passkeySettings) &&
            !isEnabled(telegram)
        ) {
            consola.warn('No login method left after OAuth2 cleanup, enabling password authentication...');
            await prisma.remnawaveSettings.update({
                where: { id: current.id },
                data: { passwordSettings: DEFAULT_PASSWORD_AUTH_SETTINGS },
            });
        }
    }

    consola.success('Remnawave settings seeded');
}
