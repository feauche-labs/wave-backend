import { InjectRedis } from '@songkeys/nestjs-redis';
import Redis from 'ioredis';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { isDevelopment } from '@common/utils/startup-app';

const CHANNEL = 'wave:restart';
const MAINTENANCE_CHANNEL = 'wave:maintenance';
const EXIT_DELAY_MS = 1_500;
const FORCE_EXIT_MS = 20_000;

/** Исходник процесса — в режиме разработки его «трогаем», чтобы сборщик заново запустил процесс. */
const DEV_ENTRY: Record<string, string> = {
    api: 'src/main.ts',
    processor: 'src/bin/processors/processors.ts',
    scheduler: 'src/bin/scheduler/scheduler.ts',
};

/**
 * Wave: перезапуск всех процессов панели (api, задачи, планировщик), чтобы применить настройки из панели.
 * Сигнал идёт через Redis; каждый процесс аккуратно завершается (SIGTERM → закрытие Nest),
 * pm2 поднимает его заново, и при запуске настройки читаются уже новые.
 */
@Injectable()
export class WaveRestartService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveRestartService.name);
    private subscriber: Redis | null = null;
    private exiting = false;
    /** Идёт подмена базы при восстановлении: запросы к API получают 503, а не «нет доступа». */
    private maintenance = false;

    constructor(@InjectRedis() private readonly redis: Redis) {}

    public async onApplicationBootstrap(): Promise<void> {
        this.subscriber = this.redis.duplicate();
        this.subscriber.on('message', (channel: string, reason: string) => {
            if (channel === MAINTENANCE_CHANNEL) this.maintenance = reason !== 'off';
            else this.exitSoon(reason);
        });
        await this.subscriber.subscribe(CHANNEL, MAINTENANCE_CHANNEL);
    }

    public async onModuleDestroy(): Promise<void> {
        await this.subscriber?.quit().catch(() => undefined);
    }

    public get isMaintenance(): boolean {
        return this.maintenance;
    }

    /** До перезапуска все процессы панели отвечают «перезапускаюсь» — сессии не теряются. */
    public async enterMaintenance(reason: string): Promise<void> {
        this.maintenance = true;
        await this.redis.publish(MAINTENANCE_CHANNEL, reason);
    }

    /** Подмена не удалась — рабочая база прежняя, снова отвечаем как обычно. */
    public async leaveMaintenance(): Promise<void> {
        this.maintenance = false;
        await this.redis.publish(MAINTENANCE_CHANNEL, 'off');
    }

    public async requestRestart(reason: string): Promise<void> {
        await this.redis.publish(CHANNEL, reason);
    }

    private exitSoon(reason: string): void {
        if (this.exiting) return;
        this.exiting = true;
        this.logger.warn(`Restarting to apply panel settings (${reason})`);

        // Пауза — чтобы ответ на «Сохранить» успел уйти в браузер.
        setTimeout(() => {
            if (isDevelopment() && !process.env.pm_id) this.scheduleDevRelaunch();
            setTimeout(() => process.exit(0), FORCE_EXIT_MS).unref();
            process.kill(process.pid, 'SIGTERM');
        }, EXIT_DELAY_MS);
    }

    /** Без pm2 (локальный стенд) процесс сам не поднимется — пересборка исходника запустит его снова. */
    private scheduleDevRelaunch(): void {
        const entry = DEV_ENTRY[process.env.INSTANCE_TYPE ?? 'api'];
        if (!entry) return;
        spawn('sh', ['-c', 'sleep 2 && touch "$0"', resolve(process.cwd(), entry)], {
            detached: true,
            stdio: 'ignore',
        }).unref();
    }
}
