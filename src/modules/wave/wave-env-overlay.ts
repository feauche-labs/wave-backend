import { PrismaClient } from '@prisma/client';
import { parse } from 'dotenv';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { decodeWaveEnvValue, isWaveEnvKey, TWaveEnvKey, WAVE_ENV_ROW_PREFIX } from './wave-env';

/** Значения до наложения настроек из панели — чтобы знать, к чему вернётся ключ, если убрать его из панели. */
const originalEnv = new Map<TWaveEnvKey, string | undefined>();
const appliedFromPanel = new Set<TWaveEnvKey>();

export const getWaveOriginalEnv = (key: TWaveEnvKey): string | undefined =>
    originalEnv.has(key) ? originalEnv.get(key) : process.env[key];

export const isWaveEnvFromPanel = (key: TWaveEnvKey): boolean => appliedFromPanel.has(key);

const readEnvFile = (): Record<string, string> => {
    const path = resolve(process.cwd(), '.env');
    try {
        return existsSync(path) ? parse(readFileSync(path)) : {};
    } catch {
        return {};
    }
};

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
    Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`timeout ${ms} ms`)), ms)),
    ]);

let applied: Promise<void> | null = null;

/**
 * Кладёт настройки, сохранённые в панели, в process.env — до того, как Nest прочитает конфигурацию.
 * Ошибка чтения не мешает запуску: панель поднимется на значениях из .env.
 */
export function applyWaveEnvOverlay(): Promise<void> {
    applied ??= load();
    return applied;
}

async function load(): Promise<void> {
    const file = readEnvFile();
    const databaseUrl = process.env.DATABASE_URL ?? file.DATABASE_URL;
    const appSecret = process.env.APP_SECRET ?? file.APP_SECRET;
    if (!databaseUrl || !appSecret) return;
    // Сборка образа (gen-doc для openapi) подставляет ненастоящую базу — там читать нечего.
    if (appSecret === 'openapi' || process.env.WAVE_SKIP_ENV_OVERLAY === '1') return;

    const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
    try {
        const rows = await withTimeout(
            prisma.waveSetting.findMany({ where: { key: { startsWith: WAVE_ENV_ROW_PREFIX } } }),
            10_000,
        );

        for (const row of rows) {
            const key = row.key.slice(WAVE_ENV_ROW_PREFIX.length);
            if (!isWaveEnvKey(key)) continue;

            let value: string | null;
            try {
                value = decodeWaveEnvValue(row.value, appSecret);
            } catch {
                // eslint-disable-next-line no-console
                console.warn(`[Wave] ${key}: could not decrypt (APP_SECRET changed?), using .env`);
                continue;
            }
            if (value === null) continue;

            if (!originalEnv.has(key)) originalEnv.set(key, process.env[key] ?? file[key]);
            process.env[key] = value;
            appliedFromPanel.add(key);
        }

        if (appliedFromPanel.size > 0) {
            // eslint-disable-next-line no-console
            console.log(`[Wave] Settings from the panel: ${[...appliedFromPanel].join(', ')}`);
        }
    } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(
            `[Wave] Could not read settings from the panel, using .env: ${
                error instanceof Error ? error.message : String(error)
            }`,
        );
    } finally {
        await prisma.$disconnect().catch(() => undefined);
    }
}
