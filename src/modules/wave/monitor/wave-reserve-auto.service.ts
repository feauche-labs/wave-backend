import { isIP } from 'node:net';

import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { TNodeIps } from '@libs/contracts/models/node-ips.schema';

import { WaveNodeChecksService } from '../nodes/wave-node-checks.service';
import { WaveNodeReserveService } from '../nodes/wave-node-reserve.service';
import { autoEligible } from './wave-blocking.logic';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { maintenanceActive } from './wave-monitor.types';

const TICK_MS = 60_000;

/**
 * Wave: «Переключать само» (как в nodeservice). Раз в минуту: у ноды с включённым флагом рабочий адрес по свежей
 * проверке (до 30 минут) не открывается из России, а из других стран открывается, — пробуем резервные по порядку и
 * переходим на первый, что открывается отовсюду. Не чаще раза в сутки на ноду (и неудачная попытка тоже ждёт сутки),
 * чтобы не сжечь все адреса подряд. Ни один не ответил — ничего не меняем и пишем об этом. Попытку сорвал сам
 * Check-Host (резервные не проверились) — пишем в событие и повторяем через 10 минут, в Telegram не шумим.
 */
@Injectable()
export class WaveReserveAutoService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveReserveAutoService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly reserve: WaveNodeReserveService,
        private readonly checks: WaveNodeChecksService,
        private readonly incidents: WaveIncidentsService,
        private readonly notifier: WaveIncidentNotifierService,
        private readonly settings: WaveMonitorSettingsService,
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
            const settings = await this.settings.get();
            if (!settings.enabled) return;
            const autos = await this.reserve.autoNodes();
            for (const uuid of autos.keys()) {
                // Одна попытка идёт минутами — за это время у других нод могли выключить «само», включить
                // обслуживание или сменить адрес. Поэтому всё читаем заново прямо перед решением по ноде.
                const [node, stored, maintenance] = await Promise.all([
                    this.prisma.nodes.findUnique({
                        where: { uuid },
                        select: { name: true, address: true, isDisabled: true, ips: true },
                    }),
                    this.reserve.record(uuid),
                    this.settings.maintenance(),
                ]);
                const reserves = ((node?.ips ?? []) as TNodeIps).filter(
                    (item) => item.status === 'RESERVE',
                );
                if (!node || !stored.auto || !reserves.length) continue;
                const latest = (await this.checks.latestGood(uuid, [node.address])).get(
                    node.address,
                );
                const now = Date.now();
                const eligible = autoEligible({
                    address: node.address,
                    isIp: isIP(node.address) !== 0,
                    disabled: node.isDisabled,
                    maintenance: maintenanceActive(maintenance.get(uuid), now),
                    lastSwitchAt: stored.lastSwitch?.at ?? null,
                    autoTriedAt: stored.autoTriedAt,
                    retrySoon: stored.autoRetrySoon,
                    latest: latest ?? null,
                    now,
                });
                if (!eligible) continue;
                await this.reserve.markAutoTried(uuid);
                const result = await this.reserve.failover(uuid);
                if (result.switched) continue; // след оставит само переключение
                const retry = result.reason === 'check_failed';
                if (retry) await this.reserve.markAutoTried(uuid, true);
                const at = new Date().toISOString();
                const open = (await this.incidents.listOpen()).filter(
                    (incident) => incident.nodeUuid === uuid && incident.kind !== 'wave',
                );
                for (const incident of open) {
                    await this.incidents.appendStep(incident.uuid, {
                        at,
                        step: retry ? 'reserve_retry' : 'reserve_failed',
                        tone: retry ? 'warn' : 'bad',
                        data: { tried: result.tried.length, reason: result.reason },
                    });
                }
                if (retry) continue;
                this.notifier.reserveFailed({
                    nodeUuid: uuid,
                    nodeName: node.name,
                    address: node.address,
                    reason: result.reason,
                    tried: result.tried,
                });
            }
        } catch (error) {
            this.logger.warn(`Reserve auto-switch: ${String(error)}`);
        } finally {
            this.running = false;
        }
    }
}
