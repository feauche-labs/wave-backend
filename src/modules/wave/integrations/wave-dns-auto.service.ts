import {
    HttpException,
    Injectable,
    Logger,
    OnApplicationBootstrap,
    OnModuleDestroy,
} from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { maintenanceActive } from '../monitor/wave-monitor.types';
import { tl } from '../wave-language';
import { autoStep, isAddressRecord, IWaveDnsRecord, normalizeIp } from './wave-dns.logic';
import { dnsChangedMessage, dnsFailedMessage } from './wave-dns.messages';
import { errorText, WaveDnsService } from './wave-dns.service';
import { WaveIntegrationsTelegramService } from './wave-integrations-telegram.service';
import { asObject } from './wave-integrations.service';

const TICK_MS = 60_000;
const DAY_MS = 86_400_000;
/** Последний известный адрес каждой ноды: { uuid: адрес }. */
const ADDRESSES_KEY = 'dns.addresses';

/**
 * Wave: автозамена DNS-записей — раз в минуту в процессе планировщика. Адрес ноды сменился (вручную, переключением
 * на резервный IP) — записи этой ноды с автозаменой получают новый адрес; каждый шаг (обновлена, уже на новом
 * адресе, своя, автозамена не включена, не вышло) — строкой в незакрытом событии ноды, а обновление и сбой — ещё и
 * в Telegram. Нода на обслуживании ждёт: смена адреса за время работ дойдёт до записей после окончания.
 * Не вышло — прежний адрес не забываем, и через минуту будет новая попытка.
 */
@Injectable()
export class WaveDnsAutoService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveDnsAutoService.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;
    private lastCleanup = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly dns: WaveDnsService,
        private readonly monitorSettings: WaveMonitorSettingsService,
        private readonly telegram: WaveIntegrationsTelegramService,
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
            await this.tick();
            if (Date.now() - this.lastCleanup > DAY_MS) {
                this.lastCleanup = Date.now();
                await this.dns.cleanup();
            }
        } catch (error) {
            this.logger.warn(`DNS auto: ${errorText(error)}`);
        } finally {
            this.running = false;
        }
    }

    private async tick(): Promise<void> {
        const nodes = await this.prisma.nodes.findMany({
            select: { uuid: true, name: true, address: true },
        });
        const stored = asObject(
            (await this.prisma.waveSetting.findUnique({ where: { key: ADDRESSES_KEY } }))?.value,
        );
        const previous = new Map(
            Object.entries(stored).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
        );
        const next: Record<string, string> = {};
        // Первый запуск — только запоминаем адреса.
        const first = previous.size === 0;
        const maintenance = await this.monitorSettings.maintenance();
        const now = Date.now();
        const changed = nodes.filter((node) => {
            const old = previous.get(node.uuid);
            if (first || !old || normalizeIp(old) === normalizeIp(node.address)) {
                next[node.uuid] = node.address;
                return false;
            }
            // Обслуживание: прежний адрес держим — замена случится сразу после окончания работ.
            next[node.uuid] = old;
            return !maintenanceActive(maintenance.get(node.uuid), now);
        });

        if (changed.length && (await this.dns.anyConnected())) {
            const done = await this.replace(changed, previous);
            for (const uuid of done) {
                const node = nodes.find((item) => item.uuid === uuid);
                if (node) next[uuid] = node.address;
            }
        } else {
            for (const node of changed) next[node.uuid] = node.address;
        }

        await this.prisma.waveSetting.upsert({
            where: { key: ADDRESSES_KEY },
            create: { key: ADDRESSES_KEY, value: next },
            update: { value: next },
        });
    }

    /** Записи нод со сменившимся адресом; вернёт ноды, по которым всё прошло (их новый адрес запоминаем). */
    private async replace(
        nodes: { address: string; name: string; uuid: string }[],
        previous: Map<string, string>,
    ): Promise<string[]> {
        let data: Awaited<ReturnType<WaveDnsService['overview']>>;
        try {
            data = await this.dns.overview(true);
        } catch (error) {
            for (const node of nodes) await this.readFailed(node.uuid, errorText(error));
            return [];
        }
        if (data.errors.length) {
            for (const node of nodes) await this.readFailed(node.uuid, data.errors.join(' '));
            return [];
        }
        const done: string[] = [];
        for (const node of nodes) {
            const old = previous.get(node.uuid) ?? '';
            const linked = data.records.filter(
                (record) =>
                    isAddressRecord(record.type) &&
                    record.nodes.some((item) => item.uuid === node.uuid),
            );
            if (!linked.length && data.domains.length) {
                await this.dns.note(node.uuid, 'none', { step: 'dns_none', tone: 'info' });
            }
            let failed = false;
            for (const record of linked) {
                if (!(await this.one(node, old, record, data.settings))) failed = true;
            }
            if (!failed) done.push(node.uuid);
        }
        return done;
    }

    /** Одна запись ноды; false — не вышло, повторим через минуту. */
    private async one(
        node: { address: string; name: string; uuid: string },
        old: string,
        record: IWaveDnsRecord,
        settings: { automaticRecords: string[] },
    ): Promise<boolean> {
        const step = autoStep({
            automatic: this.dns.automatic(settings, record),
            old,
            next: node.address,
            record,
        });
        // Номер записи — для ссылки «Открыть запись» на странице DNS.
        const base = { domain: record.name, record: record.id };
        switch (step) {
            case 'custom':
                await this.dns.note(node.uuid, record.id, {
                    step: 'dns_custom',
                    tone: 'info',
                    data: { ...base, content: record.content, address: node.address },
                });
                return true;
            case 'already':
                await this.dns.note(node.uuid, record.id, {
                    step: 'dns_already',
                    tone: 'good',
                    data: base,
                });
                return true;
            case 'other':
                await this.dns.note(node.uuid, record.id, {
                    step: 'dns_other',
                    tone: 'warn',
                    data: { ...base, content: record.content },
                });
                return true;
            case 'manual':
                await this.dns.note(node.uuid, record.id, {
                    step: 'dns_old',
                    tone: 'warn',
                    data: { ...base, from: old, to: node.address },
                });
                return true;
            default:
                break;
        }
        try {
            await this.dns.apply(
                { recordId: record.id, nodeUuid: node.uuid, expected: record.content },
                'auto',
            );
            const fresh = await this.dns.note(node.uuid, record.id, {
                step: 'dns_auto',
                tone: 'good',
                data: { ...base, from: old, to: node.address },
            });
            if (fresh && this.telegram.isOn('wave.dns_auto')) {
                this.telegram.enqueue(async () => {
                    await this.telegram.send(
                        dnsChangedMessage({
                            source: 'auto',
                            custom: false,
                            domain: record.name,
                            provider: record.provider,
                            from: record.content,
                            to: node.address,
                            nodeName: node.name,
                            user: null,
                        }),
                    );
                });
            }
            return true;
        } catch (error) {
            // Наши ошибки уже сказаны словами панели; чужие (сеть, сбой разбора) — общими словами.
            const text =
                error instanceof HttpException
                    ? errorText(error)
                    : tl('The DNS service refused the change.', 'DNS-сервис отклонил изменение.');
            const fresh = await this.dns.note(node.uuid, record.id, {
                step: 'dns_auto_failed',
                tone: 'bad',
                data: { ...base, why: text },
            });
            if (fresh && this.telegram.isOn('wave.dns_failed')) {
                this.telegram.enqueue(async () => {
                    await this.telegram.send(
                        dnsFailedMessage({
                            domain: record.name,
                            provider: record.provider,
                            from: record.content,
                            to: node.address,
                            nodeName: node.name,
                            why: text,
                        }),
                    );
                });
            }
            return false;
        }
    }

    private async readFailed(nodeUuid: string, why: string): Promise<void> {
        await this.dns.note(nodeUuid, 'read', {
            step: 'dns_read_failed',
            tone: 'bad',
            data: { why },
        });
    }
}
