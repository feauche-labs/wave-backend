import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { IWaveSwitchTrace, WaveNodeReserveService } from '../nodes/wave-node-reserve.service';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { WaveIncidentsService } from './wave-incidents.service';

/**
 * Wave: след переключения ноды на резервный IP — строка в открытых событиях ноды, сообщение в Telegram (ответом на
 * событие) и, если переключила сама панель, запись в журнале действий (ручное переключение журнал пишет сам).
 * Работает и в API (вручную из окна), и в планировщике («Переключать само»).
 */
@Injectable()
export class WaveReserveTraceService implements OnModuleInit {
    private readonly logger = new Logger(WaveReserveTraceService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly reserve: WaveNodeReserveService,
        private readonly incidents: WaveIncidentsService,
        private readonly notifier: WaveIncidentNotifierService,
    ) {}

    public onModuleInit(): void {
        this.reserve.onSwitched((trace) => this.record(trace));
    }

    private async record(trace: IWaveSwitchTrace): Promise<void> {
        const at = new Date().toISOString();
        const open = (await this.incidents.listOpen()).filter(
            (incident) => incident.nodeUuid === trace.nodeUuid && incident.kind !== 'wave',
        );
        for (const incident of open) {
            await this.incidents.appendStep(incident.uuid, {
                at,
                step: 'reserve_switched',
                tone: 'good',
                data: {
                    from: trace.from,
                    to: trace.to,
                    by: trace.by,
                    user: trace.user,
                    hosts: trace.hostsChanged,
                    dns: trace.dnsChanged,
                    bs: trace.bsChanged,
                    server: trace.server,
                },
            });
        }
        this.notifier.reserveSwitched(trace);
        if (trace.by === 'auto') {
            await this.prisma.waveAuditLog
                .create({
                    data: {
                        actorType: 'system',
                        actorName: null,
                        actorUuid: null,
                        action: 'Switched a node to a reserve IP automatically',
                        method: 'AUTO',
                        path: `/api/wave/nodes/${trace.nodeUuid}/reserve/switch`,
                        target: `${trace.nodeName}: ${trace.from} → ${trace.to}`.slice(0, 300),
                        ip: null,
                        status: 200,
                        durationMs: 0,
                    },
                })
                .catch((error: unknown) => this.logger.warn(`Audit: ${String(error)}`));
        }
    }
}
