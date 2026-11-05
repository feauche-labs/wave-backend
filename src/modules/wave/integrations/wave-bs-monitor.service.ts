import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveBsPointsService } from './wave-bs-points.service';
import { bsWatchStep, IBsWatchKey, TBsWatchState } from './wave-bs.logic';
import { bsBridgesMessage, IBsBridgeChange } from './wave-bs.messages';
import { WaveBsService } from './wave-bs.service';
import { errorText } from './wave-dns.service';
import { WaveIntegrationsTelegramService } from './wave-integrations-telegram.service';

// Раз в 5 минут; WAVE_BS_MONITOR_MS — чаще (для проверки на стенде).
const TICK_MS = Number(process.env.WAVE_BS_MONITOR_MS) || 5 * 60_000;
const STATE_KEY = 'bs.monitor';

interface IStored {
    account: null | string;
    /** ws:<точка>:<адрес:порт> или rental:<точка> → что видели и о чём уже сообщили. */
    keys: Record<string, IBsWatchKey>;
}

interface ISeen {
    hint: null | string;
    kind: 'rental' | 'ws';
    label: string;
    point: string;
    pointId: string;
    state: TBsWatchState;
}

/**
 * Wave: мосты BS Checker в фоне — в процессе планировщика. Раз в 5 минут (бесплатно) смотрит серверы активных точек
 * WebSocket и выходы аренды TCP/UDP. Перемена — только если её видно два обхода подряд (короткий сбой не шумит):
 * тогда строка в истории точки и сообщение в Telegram (раздел «Интеграции»). Первый взгляд на аккаунт — без
 * сообщений; новый выход в знакомом аккаунте (после правки или переключения на резервный IP) считается рабочим.
 */
@Injectable()
export class WaveBsMonitorService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveBsMonitorService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly bs: WaveBsService,
        private readonly points: WaveBsPointsService,
        private readonly telegram: WaveIntegrationsTelegramService,
    ) {}

    public onApplicationBootstrap(): void {
        this.timer = setInterval(() => void this.tick(), TICK_MS);
        this.timer.unref();
        setTimeout(() => void this.tick(), 90_000).unref();
    }

    public onModuleDestroy(): void {
        if (this.timer) clearInterval(this.timer);
    }

    public async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            if (!(await this.bs.connected())) return;
            const session = await this.bs.session();
            const account = this.bs.account(session);
            const data = await this.points.points();
            const seen = new Map<string, ISeen>();
            /** Все известные ключи, даже без итога сейчас («проверяет»): их прошлое не теряем. */
            const present = new Set<string>();
            if (!data.errors.ws)
                for (const point of data.ws) {
                    if (point.state !== 'active') continue;
                    for (const exit of point.exits) {
                        if (!exit.enabled) continue;
                        const key = `ws:${point.id}:${exit.key}`;
                        present.add(key);
                        const state =
                            exit.state === 'up' || exit.state === 'degraded'
                                ? 'up'
                                : exit.state === 'down'
                                  ? 'down'
                                  : null;
                        if (!state) continue;
                        seen.set(key, {
                            kind: 'ws',
                            pointId: point.id,
                            point: point.name,
                            label: exit.node ? `${exit.node.name} · ${exit.key}` : exit.key,
                            hint: exit.hint ?? null,
                            state,
                        });
                    }
                }
            if (!data.errors.rentals)
                for (const rental of data.rentals) {
                    const key = `rental:${rental.id}`;
                    present.add(key);
                    const state =
                        rental.health.up === false
                            ? 'down'
                            : rental.health.up === true
                              ? rental.health.active === 'backup'
                                  ? 'backup'
                                  : 'up'
                              : null;
                    if (!state) continue;
                    seen.set(key, {
                        kind: 'rental',
                        pointId: rental.id,
                        point: rental.label || rental.endpoint,
                        label: rental.endpoint,
                        hint: null,
                        state,
                    });
                }

            const stored = await this.read();
            const firstLook = stored.account !== account;
            // Первый взгляд — только по полному чтению: иначе после сбоя сообщим обо всём, что сломано давно.
            if (firstLook && (data.errors.ws || data.errors.rentals || data.unreadable)) return;
            const before = firstLook ? {} : stored.keys;
            const { changes, keys: next } = bsWatchStep(before, seen, firstLook);
            // Сейчас без итога («проверяет»), раздел не прочитался или точка не разобралась — прошлое сохраняем.
            for (const [key, value] of Object.entries(before))
                if (
                    !next[key] &&
                    (present.has(key) ||
                        data.unreadable > 0 ||
                        (key.startsWith('ws:') && data.errors.ws) ||
                        (key.startsWith('rental:') && data.errors.rentals))
                )
                    next[key] = value;
            await this.prisma.waveSetting.upsert({
                where: { key: STATE_KEY },
                create: { key: STATE_KEY, value: { account, keys: next } as never },
                update: { value: { account, keys: next } as never },
            });
            if (changes.length) await this.announce(account, changes);
        } catch (error) {
            this.logger.warn(`BS monitor: ${errorText(error)}`);
        } finally {
            this.running = false;
        }
    }

    private async read(): Promise<IStored> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key: STATE_KEY } });
        const value = (row?.value ?? {}) as Partial<IStored>;
        return {
            account: typeof value.account === 'string' ? value.account : null,
            keys: value.keys && typeof value.keys === 'object' ? value.keys : {},
        };
    }

    /** Строки в истории точек и сводка в Telegram: что перестало работать — одним сообщением, что заработало — другим. */
    private async announce(account: string, changes: ISeen[]): Promise<void> {
        for (const change of changes)
            await this.prisma.waveBsPointEvent
                .create({
                    data: {
                        account,
                        kind: change.kind,
                        pointId: change.pointId,
                        action:
                            change.kind === 'ws'
                                ? change.state === 'up'
                                    ? 'exit_up'
                                    : 'exit_down'
                                : `rental_${change.state}`,
                        data: { label: change.label, hint: change.hint } as never,
                        actor: null,
                    },
                })
                .catch((error: unknown) =>
                    this.logger.warn(`BS monitor event: ${errorText(error)}`),
                );
        const group = (list: ISeen[]): IBsBridgeChange[] => {
            const byPoint = new Map<string, IBsBridgeChange>();
            for (const item of list) {
                const key = `${item.kind}:${item.pointId}:${item.state}`;
                const entry = byPoint.get(key) ?? {
                    kind: item.kind,
                    point: item.point,
                    state: item.state,
                    lines: [],
                };
                if (item.kind === 'ws') entry.lines.push({ label: item.label, hint: item.hint });
                byPoint.set(key, entry);
            }
            return [...byPoint.values()];
        };
        const down = group(changes.filter((change) => change.state !== 'up'));
        const up = group(changes.filter((change) => change.state === 'up'));
        if (down.length && this.telegram.isOn('wave.bs_down'))
            this.telegram.enqueue(async () => {
                await this.telegram.send(bsBridgesMessage(down, false));
            });
        if (up.length && this.telegram.isOn('wave.bs_up'))
            this.telegram.enqueue(async () => {
                await this.telegram.send(bsBridgesMessage(up, true), { silent: true });
            });
    }
}
