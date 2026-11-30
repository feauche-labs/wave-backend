import Redis, { type RedisOptions } from 'ioredis';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { resolve } from 'node:path';

import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';

import { tl } from '../wave-language';

export interface IWaveLimiterUserState {
    ignored: boolean;
    ignoredUntil: null | string;
    permanentIgnore: boolean;
    restoreAt: null | string;
}

export interface IWaveLimiterHealth {
    lastCheck: string;
    pauseReason?: string;
    ready: boolean;
}

/** Папка движка внутри контейнера: сокет управления и база провайдеров (MaxMind). */
export const LIMITER_DIR = process.env.WAVE_LIMITER_DIR || '/var/lib/remnawave/limiter';

/**
 * Секреты на время жизни процесса: ими движок (дочерний процесс) ходит в панель, подписывает события и
 * принимает команды. Наружу не уходят, после перезапуска — новые.
 */
@Injectable()
export class WaveLimiterSecretsService {
    public readonly apiToken = randomBytes(32).toString('hex');
    public readonly webhookSecret = randomBytes(32).toString('hex');
    public readonly controlToken = randomBytes(32).toString('hex');
}

/** Номер базы Redis для движка: 8, а если панель сама сидит в 8-й — 9. */
export function limiterRedisDb(): number {
    return Number(process.env.REDIS_DB ?? '1') === 8 ? 9 : 8;
}

export function limiterRedisOptions(): RedisOptions {
    const password = process.env.REDIS_PASSWORD || undefined;
    const username = process.env.REDIS_USERNAME || undefined;
    const db = limiterRedisDb();
    if (process.env.REDIS_SOCKET)
        return { path: resolve(process.env.REDIS_SOCKET), password, username, db };
    const host = process.env.REDIS_HOST;
    const port = Number(process.env.REDIS_PORT);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
        throw new ServiceUnavailableException(
            tl('Redis is not configured for the panel.', 'Для панели не настроен Redis.'),
        );
    return { host: host.replace(/^\[|\]$/g, ''), port, password, username, db };
}

/**
 * Wave: управление движком Limiter через его сокет (только внутри контейнера, не TCP) и чтение его состояния
 * из Redis — исключений, сроков временной блокировки, изменённых настроек — даже когда движок остановлен.
 */
@Injectable()
export class WaveLimiterControlService {
    public readonly socketPath = `${LIMITER_DIR}/control.sock`;
    private processExpected = false;

    constructor(private readonly secrets: WaveLimiterSecretsService) {}

    public setProcessExpected(value: boolean): void {
        this.processExpected = value;
    }

    public isProcessExpected(): boolean {
        return this.processExpected;
    }

    public async call<T>(method: string, path: string, body?: unknown): Promise<T> {
        const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        if (payload && payload.length > 65_536)
            throw new BadRequestException(
                tl('The request is too large.', 'Слишком большой запрос.'),
            );
        return new Promise<T>((accept, reject) => {
            const req = request(
                {
                    socketPath: this.socketPath,
                    path,
                    method,
                    headers: {
                        Authorization: `Bearer ${this.secrets.controlToken}`,
                        'Content-Type': 'application/json',
                        ...(payload ? { 'Content-Length': String(payload.length) } : {}),
                    },
                },
                (res) => {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    res.on('data', (chunk: Buffer) => {
                        size += chunk.length;
                        if (size > 4 * 1024 * 1024) {
                            res.destroy();
                            reject(new ServiceUnavailableException('Limiter: response too large'));
                            return;
                        }
                        chunks.push(chunk);
                    });
                    res.on('error', () => reject(new ServiceUnavailableException(unavailable())));
                    res.on('end', () => {
                        let data: { message?: unknown; response: T };
                        try {
                            data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                        } catch {
                            reject(new ServiceUnavailableException(unavailable()));
                            return;
                        }
                        const status = res.statusCode ?? 500;
                        if (status >= 400) {
                            const message =
                                typeof data.message === 'string'
                                    ? data.message.slice(0, 500)
                                    : tl(
                                          'Limiter could not do this.',
                                          'Limiter не смог это выполнить.',
                                      );
                            reject(
                                status < 500
                                    ? new BadRequestException(message)
                                    : new ServiceUnavailableException(message),
                            );
                        } else accept(data.response);
                    });
                },
            );
            req.setTimeout(30_000, () => req.destroy(new Error('Limiter timeout')));
            req.on('error', () => reject(new ServiceUnavailableException(unavailable())));
            req.end(payload);
        });
    }

    public async health(): Promise<IWaveLimiterHealth | null> {
        try {
            return await this.call<IWaveLimiterHealth>('GET', '/health');
        } catch {
            return null;
        }
    }

    public pause(): Promise<{ paused: boolean; pendingRestores: number }> {
        return this.call('POST', '/pause', {});
    }

    public resume(): Promise<unknown> {
        return this.call('POST', '/resume', {});
    }

    private async redis<T>(fn: (client: Redis) => Promise<T>): Promise<T> {
        const client = new Redis({
            ...limiterRedisOptions(),
            lazyConnect: true,
            maxRetriesPerRequest: 1,
            connectTimeout: 3000,
            retryStrategy: () => null,
        });
        client.on('error', () => undefined);
        try {
            await client.connect();
            return await fn(client);
        } catch (error) {
            if (error instanceof BadRequestException) throw error;
            throw new ServiceUnavailableException(
                tl('Limiter storage is unavailable.', 'Хранилище Limiter недоступно.'),
            );
        } finally {
            client.disconnect();
        }
    }

    /** Сохраняет ли Redis данные на диск (AOF или RDB) — без этого временная блокировка не переживёт перезапуск. */
    public static async isPersistent(client: Redis): Promise<boolean> {
        const [aof, rdb] = await Promise.all([
            client.config('GET', 'appendonly'),
            client.config('GET', 'save'),
        ]);
        return (
            (Array.isArray(aof) && aof.includes('yes')) ||
            (Array.isArray(rdb) &&
                rdb.some((v) => typeof v === 'string' && /\b\d+\s+\d+\b/.test(v)))
        );
    }

    public async checkStorage(requirePersistence: boolean): Promise<void> {
        await this.redis(async (client) => {
            await client.ping();
            if (requirePersistence && !(await WaveLimiterControlService.isPersistent(client)))
                throw new BadRequestException(autoNeedsPersistence());
        });
    }

    /** Изменённые настройки — те же, что видит меню настроек в Telegram. */
    public overrides(): Promise<Record<string, string>> {
        return this.redis((client) => client.hgetall('config:overrides'));
    }

    public pendingRestores(): Promise<number> {
        return this.redis((client) => client.zcard('restore:queue'));
    }

    /** Один раз перенести исключения пользователей из настроек панели в общий список движка. */
    public importIgnoredUsers(ids: string[]): Promise<unknown> {
        return this.redis((client) =>
            client.eval(
                `if redis.call('EXISTS',KEYS[1])==0 then
                    for _,id in ipairs(ARGV) do redis.call('SADD',KEYS[2],id) end
                    redis.call('SET',KEYS[1],'1')
                end
                return 1`,
                2,
                'panel:legacy-whitelist-imported',
                'whitelist',
                ...ids,
            ),
        );
    }

    /** Один раз положить настройки панели в хранилище движка (при первом запуске). */
    public importSettings(values: Record<string, string>): Promise<unknown> {
        return this.redis((client) =>
            client.eval(
                `if redis.call('EXISTS',KEYS[1])==0 then
                    for i=1,#ARGV,2 do redis.call('HSETNX',KEYS[2],ARGV[i],ARGV[i+1]) end
                    redis.call('SET',KEYS[1],'1')
                end
                return 1`,
                2,
                'panel:settings-base-v1',
                'config:overrides',
                ...Object.entries(values).flat(),
            ),
        );
    }

    /** Сохранить изменяемые настройки: через работающий движок, а если он остановлен — прямо в его хранилище. */
    public async applySettings(values: Record<string, string>): Promise<void> {
        // Автоматический режим — только при хранилище с сохранением на диск, и когда движок уже работает тоже:
        // сам движок проверяет это лишь при запуске.
        if (values.ACTION_MODE === 'auto') await this.checkStorage(true);
        if (await this.health()) {
            await this.call('PUT', '/settings', values);
            return;
        }
        await this.redis(async (client) => {
            if (
                values.ACTION_MODE === 'auto' &&
                !(await WaveLimiterControlService.isPersistent(client))
            )
                throw new BadRequestException(autoNeedsPersistence());
            const result = await client
                .multi()
                .del('config:overrides')
                .hset('config:overrides', values)
                .exec();
            if (!result || result.some(([error]) => error))
                throw new Error('Settings transaction failed');
        });
    }

    public async states(ids: string[]): Promise<Record<string, IWaveLimiterUserState>> {
        const unique = [...new Set(ids)].slice(0, 250);
        if (unique.some((id) => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))))
            throw new BadRequestException(
                tl('Invalid user number.', 'Некорректный номер пользователя.'),
            );
        return this.redis(async (client) => {
            const result: Record<string, IWaveLimiterUserState> = {};
            if (!unique.length) return result;
            const pipe = client.pipeline();
            for (const id of unique) {
                pipe.sismember('whitelist', id);
                pipe.ttl(`whitelist:temp:${id}`);
                pipe.zscore('restore:queue', id);
            }
            const rows = await pipe.exec();
            if (!rows || rows.some(([error]) => error)) throw new Error('State lookup failed');
            unique.forEach((id, i) => {
                const permanent = Number(rows[i * 3][1]) === 1;
                const ttl = Number(rows[i * 3 + 1][1]);
                const restore = rows[i * 3 + 2][1];
                result[id] = {
                    ignored: permanent || ttl > 0,
                    permanentIgnore: permanent,
                    ignoredUntil: ttl > 0 ? new Date(Date.now() + ttl * 1000).toISOString() : null,
                    restoreAt:
                        restore !== null && restore !== undefined
                            ? new Date(Number(restore) * 1000).toISOString()
                            : null,
                };
            });
            return result;
        });
    }

    public async ignoredIds(): Promise<string[]> {
        return this.redis(async (client) => {
            const ids = new Set(await client.smembers('whitelist'));
            let cursor = '0';
            do {
                const [next, keys] = await client.scan(
                    cursor,
                    'MATCH',
                    'whitelist:temp:*',
                    'COUNT',
                    200,
                );
                for (const key of keys) ids.add(key.slice('whitelist:temp:'.length));
                cursor = next;
            } while (cursor !== '0' && ids.size < 1000);
            return [...ids]
                .filter((id) => /^\d+$/.test(id) && Number.isSafeInteger(Number(id)))
                .slice(0, 1000);
        });
    }
}

const unavailable = (): string =>
    tl(
        'Limiter is not running. Turn it on in the settings and wait for it to start.',
        'Limiter не запущен. Включите его в настройках и дождитесь запуска.',
    );

const autoNeedsPersistence = (): string =>
    tl(
        'Automatic disabling needs the panel storage (Valkey) to save data to disk, otherwise temporary blocks would be lost on restart. Turn it on in the panel launch file — see “Limiter: automatic disabling” in the Wave instructions. Manual mode works without it.',
        'Автоматическое отключение требует, чтобы хранилище панели (Valkey) сохраняло данные на диск, иначе сроки временной блокировки пропадут при перезапуске. Включите это в файле запуска панели — раздел «Limiter: автоматическое отключение» в инструкции Wave. Ручной режим работает и без этого.',
    );
