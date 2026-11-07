import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { IWaveIncident, WaveIncidentsService } from './wave-incidents.service';
import { TWaveTelegramEvent, WaveMonitorTelegramService } from './wave-monitor-telegram.service';
import {
    IWaveGroupNode,
    openMessage,
    reminderMessage,
    reserveFailedMessage,
    reserveSwitchedMessage,
    resolvedMessage,
    waveEndMessage,
    waveMessage,
} from './wave-monitor.messages';
import { IWaveMonitorSettings } from './wave-monitor.settings';
import { TWaveIncidentKind } from './wave-monitor.types';

const EVENT_OF: Record<TWaveIncidentKind, TWaveTelegramEvent> = {
    node_down: 'wave.node_down',
    node_blocked: 'wave.node_blocked',
    server_down: 'wave.server_down',
    cpu_high: 'wave.cpu_high',
    mem_high: 'wave.mem_high',
    channel_high: 'wave.channel_high',
    online_drop: 'wave.online_drop',
    wave: 'wave.wave',
};

/**
 * Wave: что и когда писать в Telegram о событиях нод. Только ставит задачи в очередь отправителя; каждая задача
 * перечитывает событие из базы в момент отправки — так правка волны всегда видит номер её сообщения.
 */
@Injectable()
export class WaveIncidentNotifierService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly incidents: WaveIncidentsService,
        private readonly telegram: WaveMonitorTelegramService,
    ) {}

    /** Событие открыто (не в волне). repeatOf — прошлое такое же, закрытое недавно: ответим на него тихо. */
    public opened(
        incident: IWaveIncident,
        settings: IWaveMonitorSettings,
        repeatOf: IWaveIncident | null,
    ): void {
        if (!this.telegram.isOn(EVENT_OF[incident.kind])) return;
        this.telegram.enqueue(async () => {
            const fresh = await this.incidents.get(incident.uuid);
            if (!fresh || fresh.waveUuid) return;
            const ref = await this.telegram.send(
                openMessage(fresh, settings.timeZone, !!repeatOf),
                {
                    replyTo: repeatOf?.telegram,
                    silent: !!repeatOf || (fresh.severity === 'warn' && settings.warnSilent),
                },
            );
            if (ref) await this.incidents.setTelegram(fresh.uuid, ref);
        });
    }

    /** Событие закрыто — ответ на его сообщение (если оно было). */
    public resolved(incident: IWaveIncident, settings: IWaveMonitorSettings): void {
        if (!incident.telegram || incident.kind === 'wave') return;
        const recovery = incident.kind === 'node_down' ? 'wave.node_up' : EVENT_OF[incident.kind];
        if (!this.telegram.isOn(recovery)) return;
        const text = resolvedMessage(incident);
        if (!text) return;
        const telegram = incident.telegram;
        this.telegram.enqueue(async () => {
            await this.telegram.send(text, {
                replyTo: telegram,
                silent:
                    incident.severity === 'warn'
                        ? settings.warnSilent
                        : incident.resolvedBy !== 'auto',
            });
        });
    }

    /** Волна изменилась: первое сообщение или правка без звука; закончилась — ещё и тихий ответ. */
    public wave(waveUuid: string, settings: IWaveMonitorSettings): void {
        if (!this.telegram.isOn('wave.wave')) return;
        this.telegram.enqueue(async () => {
            const wave = await this.incidents.get(waveUuid);
            if (!wave) return;
            const finished = wave.status === 'resolved';
            const text = waveMessage(
                wave,
                await this.groupNodes(wave),
                settings.timeZone,
                finished,
            );
            if (!wave.telegram) {
                if (finished) return;
                const ref = await this.telegram.send(text);
                if (ref) await this.incidents.setTelegram(wave.uuid, ref);
                return;
            }
            await this.telegram.edit(wave.telegram, text);
            if (finished) {
                await this.telegram.send(waveEndMessage(wave), {
                    replyTo: wave.telegram,
                    silent: true,
                });
            }
        });
    }

    /**
     * Переключение на резервный IP — ответом на открытое событие ноды (блокировка, не на связи), если оно ушло в
     * Telegram, иначе отдельным сообщением.
     */
    public reserveSwitched(
        trace: Parameters<typeof reserveSwitchedMessage>[0] & { nodeUuid: string },
    ): void {
        if (!this.telegram.isOn('wave.reserve_switched')) return;
        this.telegram.enqueue(async () => {
            await this.telegram.send(reserveSwitchedMessage(trace), {
                replyTo: await this.openRef(trace.nodeUuid),
            });
        });
    }

    /** Само не переключило — тоже ответом на событие ноды. */
    public reserveFailed(
        data: Parameters<typeof reserveFailedMessage>[0] & { nodeUuid: string },
    ): void {
        if (!this.telegram.isOn('wave.reserve_switched')) return;
        this.telegram.enqueue(async () => {
            await this.telegram.send(reserveFailedMessage(data), {
                replyTo: await this.openRef(data.nodeUuid),
            });
        });
    }

    /** Сценарий что-то сделал с хостами ноды (или не стал) — ответом на событие ноды, если оно ушло в Telegram. */
    public scenario(nodeUuid: string, text: string, silent = false): void {
        if (!this.telegram.isOn('wave.scenario')) return;
        this.telegram.enqueue(async () => {
            await this.telegram.send(text, { replyTo: await this.openRef(nodeUuid), silent });
        });
    }

    /** Сообщение открытого события ноды (сама нода или её волна) — чтобы ответить на него. */
    private async openRef(nodeUuid: string) {
        const open = await this.prisma.waveNodeIncident.findMany({
            where: { nodeUuid, status: 'open' },
            orderBy: { openedAt: 'desc' },
            select: { uuid: true, waveUuid: true },
        });
        for (const row of open) {
            const incident = await this.incidents.get(row.waveUuid ?? row.uuid);
            if (incident?.telegram) return incident.telegram;
        }
        return undefined;
    }

    public remind(incident: IWaveIncident, hours: number): void {
        if (!incident.telegram || !this.telegram.isOn('wave.reminder')) return;
        const ref = incident.telegram;
        this.telegram.enqueue(async () => {
            await this.telegram.send(reminderMessage(incident, hours), { replyTo: ref });
            await this.incidents.setTelegram(incident.uuid, {
                ...ref,
                lastReminderAt: new Date().toISOString(),
            });
        });
    }

    /** Ноды группы волны: в волне (не на связи / вернулась) и остальные на связи. */
    private async groupNodes(wave: IWaveIncident): Promise<IWaveGroupNode[]> {
        const members = await this.incidents.members(wave.uuid);
        const result: IWaveGroupNode[] = members.map((member) => ({
            kind: member.kind,
            name: member.nodeName ?? '—',
            state:
                member.status === 'open'
                    ? 'down'
                    : member.resolvedBy === 'auto'
                      ? 'back'
                      : 'closed',
            since: member.openedAt,
            ...(member.details?.payment
                ? {
                      payment: {
                          overdue: Boolean(
                              (member.details.payment as { overdue?: boolean }).overdue,
                          ),
                      },
                  }
                : {}),
        }));
        const inWave = new Set(members.map((member) => member.nodeUuid));
        const [type, value] = (wave.groupKey ?? '').split(':');
        if (!value) return result;
        const others = await this.prisma.nodes.findMany({
            where:
                type === 'provider'
                    ? { providerUuid: value, isDisabled: false }
                    : { providerUuid: null, countryCode: value, isDisabled: false },
            select: { uuid: true, name: true, isConnected: true },
        });
        for (const node of others) {
            if (inWave.has(node.uuid) || !node.isConnected) continue;
            result.push({ name: node.name, state: 'up' });
        }
        return result;
    }
}
