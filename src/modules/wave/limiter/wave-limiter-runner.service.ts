import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';

import { tl, waveLanguage } from '../wave-language';
import {
    LIMITER_DIR,
    limiterRedisOptions,
    WaveLimiterControlService,
    WaveLimiterSecretsService,
} from './wave-limiter-control.service';
import { WaveLimiterService } from './wave-limiter.service';
import { LIMITER_ENGINE_VERSION } from './wave-limiter.settings';

// Путь меняется только на стенде разработки (панель запущена с компьютера, не из образа).
const BINARY = process.env.WAVE_LIMITER_BINARY || '/usr/local/bin/remnawave-limiter';
/** Движок работает от отдельного пользователя без доступа к секретам панели. */
const ENGINE_UID = 10001;
const TICK_MS = 30_000;
const CLEANUP_MS = 6 * 3600_000;

/** Движок запускает только один процесс: API с номером 0 (их может быть несколько — API_INSTANCES). */
export const isLimiterHost = (): boolean =>
    (!process.env.INSTANCE_TYPE || process.env.INSTANCE_TYPE === 'api') &&
    (process.env.INSTANCE_ID ?? '0') === '0';

function redisUrl(): string {
    const options = limiterRedisOptions();
    const auth =
        options.password || options.username
            ? `${encodeURIComponent(options.username ?? '')}${options.password ? `:${encodeURIComponent(options.password)}` : ''}@`
            : '';
    if (options.path) {
        const path = options.path.split('/').map(encodeURIComponent).join('/');
        return `unix://${auth}${path}?db=${options.db}`;
    }
    const host = options.host?.includes(':') ? `[${options.host}]` : options.host;
    return `redis://${auth}${host}:${options.port}/${options.db}`;
}

/**
 * Wave: запускает движок Limiter (Go, syvlech/remnawave-limiter с переходником RemnaDrop) дочерним
 * процессом API — без отдельного контейнера. Раз в 30 секунд сверяет настройки: изменились доступы или
 * исключения — перезапускает движок, предварительно дождавшись окончания начатых действий.
 */
@Injectable()
export class WaveLimiterRunnerService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(WaveLimiterRunnerService.name);
    private interval?: NodeJS.Timeout;
    private initial?: NodeJS.Timeout;
    private cleanupTimer?: NodeJS.Timeout;
    private child?: ChildProcess;
    private fingerprint = '';
    private closing = false;
    private processing = false;
    private nextStartAt = 0;
    private ready = false;
    private restoring = false;
    private lastCheck: null | string = null;

    constructor(
        private readonly limiter: WaveLimiterService,
        private readonly secrets: WaveLimiterSecretsService,
        private readonly control: WaveLimiterControlService,
    ) {}

    public status() {
        return {
            embedded: true,
            installed: existsSync(BINARY),
            running: this.isRunning(),
            ready: this.ready,
            restoring: this.restoring,
            lastCheck: this.lastCheck,
            version: LIMITER_ENGINE_VERSION,
        };
    }

    public onApplicationBootstrap(): void {
        if (!isLimiterHost()) return;
        this.interval = setInterval(() => void this.tick(), TICK_MS);
        this.initial = setTimeout(() => void this.tick(), 5000);
        this.cleanupTimer = setInterval(
            () => void this.limiter.cleanup().catch((e) => this.logger.warn(String(e))),
            CLEANUP_MS,
        );
        this.cleanupTimer.unref();
    }

    public async onApplicationShutdown(): Promise<void> {
        this.closing = true;
        if (this.interval) clearInterval(this.interval);
        if (this.initial) clearTimeout(this.initial);
        if (this.cleanupTimer) clearInterval(this.cleanupTimer);
        await this.limiter.withRuntimeChange(async () => {
            if (this.isRunning()) {
                // Пауза закрывает приём новых действий; вторая попытка — чтобы начатое успело записаться.
                for (let attempt = 0; attempt < 2; attempt++) {
                    try {
                        await this.control.pause();
                        break;
                    } catch {
                        this.logger.warn(`Limiter shutdown drain failed (attempt ${attempt + 1})`);
                    }
                }
            }
            await this.stop(15_000);
        });
    }

    private isRunning(child = this.child): boolean {
        return !!child?.pid && child.exitCode === null && child.signalCode === null;
    }

    private async stop(graceMs = 6000): Promise<void> {
        const old = this.child;
        this.child = undefined;
        this.fingerprint = '';
        this.ready = false;
        this.restoring = false;
        if (!old || !this.isRunning(old)) {
            this.control.setProcessExpected(false);
            return;
        }
        const exited = new Promise<void>((resolve) => old.once('exit', () => resolve()));
        old.kill('SIGTERM');
        let deadline: NodeJS.Timeout | undefined;
        await Promise.race([
            exited,
            new Promise<void>((resolve) => {
                deadline = setTimeout(resolve, graceMs);
            }),
        ]);
        if (deadline) clearTimeout(deadline);
        if (this.isRunning(old)) old.kill('SIGKILL');
        this.control.setProcessExpected(false);
    }

    /** Окружение движка: только его настройки, без базы, JWT и прочих секретов панели. */
    private environment(settings: Record<string, string>): NodeJS.ProcessEnv {
        const env: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            HOME: LIMITER_DIR,
            TMPDIR: '/tmp',
        };
        for (const [key, value] of Object.entries(settings)) {
            if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== 'string')
                throw new Error('Invalid Limiter environment');
            env[key] = value;
        }
        const base = `http://127.0.0.1:${process.env.APP_PORT || '3000'}/api/wave/limiter`;
        env.REMNAWAVE_API_URL = `${base}/bridge`;
        env.REMNAWAVE_API_TOKEN = this.secrets.apiToken;
        env.WEBHOOK_URL = `${base}/webhook`;
        env.WEBHOOK_SECRET = this.secrets.webhookSecret;
        env.WEBHOOK_SECRET_HEADER = 'false';
        env.REMNADROP_PANEL_CONTROL_SOCKET = this.control.socketPath;
        env.REMNADROP_PANEL_CONTROL_TOKEN = this.secrets.controlToken;
        env.REDIS_URL = redisUrl();
        env.LANGUAGE = waveLanguage();
        env.TIMEZONE = process.env.LIMITER_TIMEZONE || process.env.TZ || 'Europe/Moscow';
        env.ASN_DATABASE_PATH = join(LIMITER_DIR, 'geoip', 'GeoLite2-ASN.mmdb');
        env.HEALTH_ADDR = '';
        return env;
    }

    private async tick(): Promise<void> {
        if (this.closing || this.processing) return;
        this.processing = true;
        try {
            const config = await this.limiter.runtimeConfig();
            let restoreOnly = false;
            if (!config.enabled) {
                try {
                    const paused = await this.limiter.pauseForStop(this.isRunning(), () =>
                        this.stop(),
                    );
                    if (paused === null) return; // Включили, пока шла проверка.
                    if (paused.pendingRestores === 0) return;
                    restoreOnly = true;
                    this.restoring = true;
                    this.ready = false;
                } catch {
                    await this.limiter.heartbeat(
                        tl(
                            'Could not stop Limiter safely: the restore queue is unavailable.',
                            'Не удалось безопасно остановить Limiter: очередь восстановления недоступна.',
                        ),
                    );
                    return;
                }
            }
            if (!existsSync(BINARY))
                throw new Error(
                    tl(
                        'The Limiter engine is missing in this panel image. Update the panel.',
                        'В образе панели нет движка Limiter. Обновите панель.',
                    ),
                );
            if (Date.now() < this.nextStartAt) return;
            const env = this.environment(config.env);
            const digest = createHash('sha256').update(JSON.stringify(env)).digest('hex');
            if (this.isRunning() && digest === this.fingerprint) {
                let health = await this.control.health();
                if (health?.pauseReason && config.enabled)
                    health = await this.limiter.activateStartup();
                this.ready = Boolean(health?.ready);
                this.lastCheck = health?.lastCheck ?? null;
                this.restoring = restoreOnly;
                await this.limiter.heartbeat(
                    this.ready || restoreOnly
                        ? null
                        : tl(
                              'Limiter is starting or not responding.',
                              'Limiter запускается или не отвечает.',
                          ),
                    this.lastCheck,
                );
                return;
            }
            await this.control.checkStorage(config.enabled && config.mode === 'auto');
            mkdirSync(join(LIMITER_DIR, 'geoip'), { recursive: true });
            const started = await this.limiter.withRuntimeChange(async () => {
                if (this.child) {
                    // Смена доступов или исключений — новый процесс. Сначала дождаться начатых действий;
                    // очередь временных блокировок переживает перезапуск.
                    if (this.isRunning()) {
                        try {
                            await this.control.pause();
                        } catch {
                            await this.limiter.heartbeat(
                                tl(
                                    'Could not restart Limiter safely; the previous check keeps working.',
                                    'Не удалось безопасно перезапустить Limiter; работает предыдущая проверка.',
                                ),
                            );
                            return false;
                        }
                    }
                    await this.stop();
                }
                if (this.closing) return false;
                this.logger.log(`Starting embedded Limiter ${LIMITER_ENGINE_VERSION}`);
                this.control.setProcessExpected(true);
                const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
                const child = spawn(BINARY, [], {
                    cwd: LIMITER_DIR,
                    env,
                    ...(asRoot ? { uid: ENGINE_UID, gid: ENGINE_UID } : {}),
                    stdio: ['ignore', 'pipe', 'pipe'],
                });
                this.child = child;
                this.fingerprint = digest;
                child.once('error', (error) => {
                    if (this.child !== child) return;
                    this.child = undefined;
                    this.fingerprint = '';
                    this.ready = false;
                    this.control.setProcessExpected(false);
                    this.nextStartAt = Date.now() + 30_000;
                    this.logger.error(`Limiter: ${error.message}`);
                });
                child.once('exit', (code, signal) => {
                    if (this.child !== child || this.closing) return;
                    this.logger.warn(`Limiter exited: code=${code} signal=${signal}`);
                    this.child = undefined;
                    this.fingerprint = '';
                    this.ready = false;
                    this.control.setProcessExpected(false);
                    this.nextStartAt = Date.now() + 30_000;
                    void this.limiter
                        .heartbeat(
                            tl(
                                `Limiter stopped unexpectedly (code ${code ?? signal}). It will be restarted in 30 seconds.`,
                                `Limiter неожиданно остановился (код ${code ?? signal}). Через 30 секунд он будет перезапущен.`,
                            ),
                        )
                        .catch(() => undefined);
                });
                // Вывод движка — в журнал контейнера: по нему видно, почему он не стартует.
                child.stdout?.on('data', (chunk: Buffer) =>
                    this.logger.debug(chunk.toString('utf8').trim().slice(0, 1000)),
                );
                child.stderr?.on('data', (chunk: Buffer) =>
                    this.logger.warn(chunk.toString('utf8').trim().slice(0, 1000)),
                );
                await new Promise<void>((resolve, reject) => {
                    child.once('spawn', resolve);
                    child.once('error', reject);
                });
                if (this.closing) {
                    await this.stop();
                    return false;
                }
                return true;
            });
            if (!started) return;
            let health = await this.control.health();
            if (health?.pauseReason && config.enabled)
                health = await this.limiter.activateStartup();
            this.ready = Boolean(health?.ready);
            this.lastCheck = health?.lastCheck ?? null;
            this.restoring = restoreOnly;
            await this.limiter.heartbeat(null, this.lastCheck);
        } catch (error) {
            const reason = error instanceof Error ? error.message : 'Unknown Limiter error';
            this.logger.warn(reason);
            await this.limiter.heartbeat(reason).catch(() => undefined);
            // Неудачная проверка перед запуском не убивает работающий старый процесс.
            if (!this.isRunning()) this.control.setProcessExpected(false);
        } finally {
            this.processing = false;
        }
    }
}
