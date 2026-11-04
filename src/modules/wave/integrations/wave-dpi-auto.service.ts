import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { errorText } from './wave-dns.service';
import { WaveDpiService } from './wave-dpi.service';

const TICK_MS = 30_000;
const DAY_MS = 86_400_000;

/**
 * Wave: DPI Checker в фоне — в процессе планировщика: раз в полминуты собирает итоги идущих проверок из панели
 * (итог приходит, даже если страницу никто не открыл) и запускает проверки по расписанию. Запуск по расписанию —
 * в журнал действий: проверки платные, и видно, когда и сколько их ушло.
 */
@Injectable()
export class WaveDpiAutoService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveDpiAutoService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private lastCleanup = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly dpi: WaveDpiService,
    ) {}

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.run(), TICK_MS);
        this.timer.unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    public async run(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            await this.dpi.collect();
            const run = await this.dpi.runSchedule();
            if (run && (run.started || run.failed.length)) {
                await this.prisma.waveAuditLog
                    .create({
                        data: {
                            actorType: 'system',
                            actorName: null,
                            actorUuid: null,
                            action: 'Started scheduled DPI checks',
                            method: 'AUTO',
                            path: '/api/wave/integrations/dpi/schedule',
                            target: `${run.started} / ${run.started + run.failed.length}`,
                            ip: null,
                            status: run.failed.length ? 207 : 200,
                            durationMs: 0,
                        },
                    })
                    .catch((error: unknown) => this.logger.warn(`Audit: ${errorText(error)}`));
            }
            if (Date.now() - this.lastCleanup > DAY_MS) {
                this.lastCleanup = Date.now();
                await this.dpi.cleanup();
            }
        } catch (error) {
            this.logger.warn(`DPI auto: ${errorText(error)}`);
        } finally {
            this.running = false;
        }
    }
}
