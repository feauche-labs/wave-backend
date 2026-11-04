import { BadRequestException, Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { IWaveTimelineStep } from '../monitor/wave-monitor.types';
import { tl } from '../wave-language';
import {
    fitsRecord,
    hostDomains,
    inZone,
    isAddressRecord,
    IWaveDnsNodeRef,
    IWaveDnsRecord,
    linkRecord,
    normalizeIp,
    recordName,
    TWaveDnsProvider,
} from './wave-dns.logic';
import { dnsChangedMessage } from './wave-dns.messages';
import { WaveIntegrationsTelegramService } from './wave-integrations-telegram.service';
import { asList, asObject, WaveIntegrationsService } from './wave-integrations.service';
import { IWaveIntegrationSession } from './wave-integrations.types';

/**
 * Wave: DNS-записи доменов в Cloudflare и REG.RU — какие из них ведут на ноды, замена адреса (адресом ноды или
 * своим), автозамена у выбранных записей и история замен. Связи «запись → нода», отметки «свой адрес» и
 * автозамена лежат в wave_settings; история — в wave_dns_changes (90 дней).
 * Одну запись меняет кто-то один: и в этом процессе, и в другом (API и планировщик) — блокировка в базе.
 */

/** Объекты «номер записи → значение» в wave_settings; меняются по ключу одной командой SQL. */
const KEYS = {
    /** Записи с автозаменой: { id: true }. */
    auto: 'dns.auto',
    /** Связь записи с нодой: { id: uuid ноды }. */
    links: 'dns.links',
    /** Свой адрес записи: { id: адрес }. */
    custom: 'dns.custom',
} as const;
const CACHE_MS = 30_000;
const KEEP_DAYS = 90;
const PROVIDERS: TWaveDnsProvider[] = ['cloudflare', 'regru'];

export interface IWaveDnsDomain {
    /** Домены хостов Ремны в этой зоне. */
    hosts: string[];
    name: string;
    provider: TWaveDnsProvider;
}

export interface IWaveDnsSettings {
    /** Записи с автозаменой: адрес ноды сменился — запись меняется сама. */
    automaticRecords: string[];
}

export interface IWaveDnsOverview {
    checkedAt: string;
    domains: IWaveDnsDomain[];
    /** Какой сервис не ответил — словами. */
    errors: string[];
    records: IWaveDnsRecord[];
    settings: IWaveDnsSettings;
    /** Домены хостов, которых нет ни в одной подключённой зоне. */
    unmanaged: string[];
}

/** Откуда замена: вручную в окне, автозамена или переключение на резервный IP. */
export type TWaveDnsSource = 'auto' | 'manual' | 'switch';

export interface IWaveDnsApply {
    /** Свой адрес вместо адреса ноды. */
    address?: string;
    /** Какой адрес у записи был, когда её показали: изменилась с тех пор — не трогаем. */
    expected: string;
    nodeUuid?: string;
    recordId: string;
}

export interface IWaveDnsApplied {
    changed: boolean;
    domain: string;
    from: string;
    nodeName: null | string;
    own: boolean;
    to: string;
}

type TLoaded = Omit<IWaveDnsOverview, 'settings'>;

@Injectable()
export class WaveDnsService {
    private readonly logger = new Logger(WaveDnsService.name);
    private cache: { at: number; data: TLoaded; scope: string } | null = null;
    /** Записи, которые меняются в этом процессе прямо сейчас. */
    private readonly locks = new Set<string>();
    /** Что уже написано в событие ноды по каждой записи: одна строка на состояние, а не на каждую минуту. */
    private readonly noted = new Map<string, string>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly integrations: WaveIntegrationsService,
        private readonly incidents: WaveIncidentsService,
        private readonly telegram: WaveIntegrationsTelegramService,
    ) {}

    // ── Чтение ──────────────────────────────────────────────────────────────────────

    /** Зоны, записи и их ноды; кэш 30 секунд (force — перечитать у сервисов). */
    public async overview(force = false): Promise<IWaveDnsOverview> {
        const scope = await this.scope();
        let cache = this.cache;
        if (force || !cache || cache.scope !== scope || Date.now() - cache.at > CACHE_MS) {
            cache = { scope, at: Date.now(), data: await this.load() };
        }
        if (scope !== (await this.scope())) throw new BadRequestException(changedText());
        this.cache = cache;
        return { ...cache.data, settings: await this.settings() };
    }

    public async settings(): Promise<IWaveDnsSettings> {
        const value = asObject(await this.read(KEYS.auto));
        return { automaticRecords: Object.keys(value).filter((id) => value[id] === true) };
    }

    public automatic(settings: IWaveDnsSettings, record: Pick<IWaveDnsRecord, 'id'>): boolean {
        return settings.automaticRecords.includes(record.id);
    }

    /** История замен — новые сверху. */
    public async history(limit = 100) {
        return this.prisma.waveDnsChange.findMany({
            orderBy: { createdAt: 'desc' },
            take: Math.min(500, Math.max(1, limit)),
        });
    }

    /** A/AAAA-записи с этим адресом — для плана переключения на резервный IP; не ответили — почему. */
    public async recordsOn(
        address: string,
    ): Promise<{ note: null | string; records: IWaveDnsRecord[] }> {
        if (!(await this.anyConnected())) return { records: [], note: null };
        try {
            const data = await this.overview(true);
            const target = normalizeIp(address);
            return {
                records: data.records.filter(
                    (record) =>
                        isAddressRecord(record.type) && normalizeIp(record.content) === target,
                ),
                note: data.errors.length
                    ? tl(
                          `Not every DNS service answered (${data.errors.join('; ')}) — check the records with the old IP yourself.`,
                          `Не все DNS-сервисы ответили (${data.errors.join('; ')}) — записи со старым IP проверьте вручную.`,
                      )
                    : null,
            };
        } catch (error) {
            return {
                records: [],
                note: tl(
                    `DNS services did not answer (${errorText(error)}) — change the records with the old IP yourself.`,
                    `DNS-сервисы не ответили (${errorText(error)}) — записи со старым IP поменяйте вручную.`,
                ),
            };
        }
    }

    public async anyConnected(): Promise<boolean> {
        for (const provider of PROVIDERS)
            if (await this.integrations.connected(provider)) return true;
        return false;
    }

    // ── Изменения ───────────────────────────────────────────────────────────────────

    /** Автозамена записи: только A/AAAA с одной нодой и не со своим адресом. */
    public async setAuto(recordId: string, enabled: boolean): Promise<IWaveDnsSettings> {
        const data = await this.overview();
        const record = data.records.find((item) => item.id === recordId);
        if (enabled) {
            if (!record || !isAddressRecord(record.type) || record.nodes.length !== 1)
                throw new BadRequestException(
                    tl(
                        'Choose an A/AAAA record linked to one node.',
                        'Выберите A/AAAA-запись, связанную с одной нодой.',
                    ),
                );
            if (record.custom)
                throw new BadRequestException(
                    tl(
                        'The record has its own address. Put back the node address in the record window — then automatic replacement can be turned on.',
                        'У записи свой адрес. Верните адрес ноды в окне записи — тогда автозамену можно включить.',
                    ),
                );
        }
        if (enabled) await this.merge(KEYS.auto, { [recordId]: true });
        else await this.drop(KEYS.auto, [recordId]);
        return this.settings();
    }

    /**
     * Заменить адрес записи: адресом ноды или своим. Запись перечитывается у сервиса; с тех пор как её показали,
     * она изменилась или подключили другой аккаунт — ничего не трогаем.
     */
    public async apply(
        body: IWaveDnsApply,
        source: TWaveDnsSource,
        actor: null | string = null,
    ): Promise<IWaveDnsApplied> {
        if (this.locks.has(body.recordId))
            throw new BadRequestException(
                tl(
                    'This record is already being updated. Wait for the result.',
                    'Эта запись уже обновляется. Дождитесь результата.',
                ),
            );
        this.locks.add(body.recordId);
        try {
            // Другой процесс панели (API или планировщик) мог взяться за ту же запись — ждём его.
            return await this.prisma.$transaction(
                async (tx) => {
                    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`wave-dns|${body.recordId}`}))::text AS locked`;
                    return this.applyLocked(body, source, actor);
                },
                { maxWait: 10_000, timeout: 180_000 },
            );
        } finally {
            this.locks.delete(body.recordId);
        }
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveDnsChange.deleteMany({
            where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } },
        });
    }

    /** Строка в незакрытые события ноды; то же состояние той же записи второй раз не пишется. */
    public async note(
        nodeUuid: string,
        key: string,
        step: Omit<IWaveTimelineStep, 'at'>,
    ): Promise<boolean> {
        const mark = `${nodeUuid}|${key}`;
        const sign = `${step.step}|${JSON.stringify(step.data ?? {})}`;
        if (this.noted.get(mark) === sign) return false;
        this.noted.set(mark, sign);
        if (this.noted.size > 1000) this.noted.clear();
        try {
            const open = (await this.incidents.listOpen()).filter(
                (incident) => incident.nodeUuid === nodeUuid && incident.kind !== 'wave',
            );
            for (const incident of open) {
                await this.incidents.appendStep(incident.uuid, {
                    at: new Date().toISOString(),
                    ...step,
                });
            }
        } catch (error) {
            this.logger.warn(`DNS note: ${errorText(error)}`);
        }
        return true;
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    private async applyLocked(
        body: IWaveDnsApply,
        source: TWaveDnsSource,
        actor: null | string,
    ): Promise<IWaveDnsApplied> {
        const scope = await this.scope();
        const data = await this.overview(true);
        const record = data.records.find((item) => item.id === body.recordId);
        const own = body.address !== undefined;
        const node: IWaveDnsNodeRef | null = own
            ? null
            : source === 'auto'
              ? (record?.nodes.find((item) => item.uuid === body.nodeUuid) ?? null)
              : await this.prisma.nodes.findUnique({
                    where: { uuid: body.nodeUuid ?? '' },
                    select: { uuid: true, name: true, address: true },
                });
        if (!record || (!own && !node))
            throw new BadRequestException(
                tl(
                    'The link between the record and the node has changed. Refresh the list.',
                    'Связь записи и ноды изменилась. Обновите список.',
                ),
            );
        if (normalizeIp(record.content) !== normalizeIp(body.expected))
            throw new BadRequestException(
                tl(
                    'The DNS record has already changed. Refresh the list before replacing.',
                    'DNS-запись уже изменилась. Обновите список перед заменой.',
                ),
            );
        if (!isAddressRecord(record.type))
            throw new BadRequestException(
                tl('Only A/AAAA records can get an IP.', 'Замена IP доступна только для A/AAAA.'),
            );
        const address = normalizeIp(own ? (body.address ?? '') : (node?.address ?? ''));
        if (!fitsRecord(record.type, address))
            throw new BadRequestException(
                own
                    ? record.type === 'A'
                        ? tl(
                              'Enter an IPv4 address, for example 203.0.113.10: this is an A record.',
                              'Введите IPv4-адрес, например 203.0.113.10: это A-запись.',
                          )
                        : tl(
                              'Enter an IPv6 address, for example 2001:db8::1: this is an AAAA record.',
                              'Введите IPv6-адрес, например 2001:db8::1: это AAAA-запись.',
                          )
                    : tl(
                          'The node address does not fit the record type (A for IPv4, AAAA for IPv6).',
                          'Адрес ноды не подходит записи (A — для IPv4, AAAA — для IPv6).',
                      ),
            );
        const session = await this.integrations.session(record.provider);
        if (scope !== (await this.scope())) throw new BadRequestException(changedText());
        if (source === 'auto' && !this.automatic(await this.settings(), record))
            throw new BadRequestException(
                tl(
                    'Automatic replacement of this record is off.',
                    'Автозамена этой записи выключена.',
                ),
            );
        const result: IWaveDnsApplied = {
            changed: false,
            domain: record.name,
            from: record.content,
            to: address,
            nodeName: node?.name ?? null,
            own,
        };
        if (address === normalizeIp(record.content)) {
            await this.remember(record, address, node, own);
            return result;
        }
        try {
            if (record.provider === 'cloudflare') {
                const answer = await this.integrations.request(
                    'cloudflare',
                    `/zones/${encodeURIComponent(record.zoneId)}/dns_records/${encodeURIComponent(record.recordId)}`,
                    { method: 'PATCH', body: { content: address }, session },
                );
                if (answer.success !== true) throw new Error('refused');
            } else {
                await this.replaceRegru(record, address, data.records, session);
            }
            await this.remember(record, address, node, own);
            await this.log(
                record,
                address,
                source,
                own,
                'success',
                node?.name ?? null,
                null,
                actor,
            );
            if (source === 'manual') await this.traceManual(record, address, node, own, actor);
            return { ...result, changed: true };
        } catch (error) {
            await this.log(
                record,
                address,
                source,
                own,
                (error as { partial?: boolean } | null)?.partial ? 'partial' : 'error',
                node?.name ?? null,
                errorText(error),
                actor,
            );
            throw error instanceof Error && error.message === 'refused'
                ? new BadRequestException(
                      tl('Cloudflare did not change the record.', 'Cloudflare не изменил запись.'),
                  )
                : error;
        } finally {
            this.cache = null;
        }
    }

    /** У REG.RU записи не меняются: добавляем новую с тем же TTL, сверяемся, удаляем старую. */
    private async replaceRegru(
        record: IWaveDnsRecord,
        address: string,
        records: IWaveDnsRecord[],
        session: IWaveIntegrationSession,
    ): Promise<void> {
        const same = (item: IWaveDnsRecord) =>
            item.provider === record.provider &&
            item.name === record.name &&
            item.type === record.type &&
            normalizeIp(item.content) === address;
        if (!records.some(same)) {
            await this.integrations.reg(
                record.type === 'A' ? 'zone/add_alias' : 'zone/add_aaaa',
                {
                    domains: [{ dname: record.zone }],
                    subdomain: record.subname,
                    ipaddr: address,
                    ttl: record.ttl,
                },
                session,
            );
        }
        const verified = await this.load();
        if (!verified.records.some(same))
            throw new BadRequestException(
                tl(
                    'The new record is not confirmed. The old record is kept. Check REG.RU.',
                    'Новая запись не подтверждена. Старая запись сохранена. Проверьте REG.RU.',
                ),
            );
        try {
            await this.integrations.reg(
                'zone/remove_record',
                {
                    domains: [{ dname: record.zone }],
                    subdomain: record.subname,
                    record_type: record.type,
                    content: record.content,
                },
                session,
            );
        } catch {
            throw Object.assign(
                new BadRequestException(
                    tl(
                        'The new record is added, the old one is not removed. Check both records in REG.RU before repeating.',
                        'Новая запись добавлена, старая не удалена. Проверьте обе записи в REG.RU перед повтором.',
                    ),
                ),
                { partial: true },
            );
        }
    }

    /**
     * После замены: связь записи с нодой, отметка «свой адрес», автозамена. У REG.RU номер записи включает адрес —
     * после замены это уже другая запись, и её настройки переезжают на новый номер.
     */
    private async remember(
        record: IWaveDnsRecord,
        address: string,
        node: IWaveDnsNodeRef | null,
        own: boolean,
    ): Promise<void> {
        const id =
            record.provider === 'cloudflare'
                ? record.id
                : [
                      record.provider,
                      record.zoneId,
                      [record.subname, record.type, address].join(':'),
                  ].join('|');
        // Связь с нодой: выбранная нода, а со своим адресом — прежняя нода записи. У REG.RU новый номер записи —
        // связь переезжает на него, иначе запись со своим адресом осталась бы без ноды.
        const linkTo = node?.uuid ?? (record.nodes.length === 1 ? record.nodes[0].uuid : null);
        if (linkTo) await this.merge(KEYS.links, { [id]: linkTo });
        if (id !== record.id) await this.drop(KEYS.links, [record.id]);
        await this.drop(KEYS.custom, [record.id, id]);
        if (own) await this.merge(KEYS.custom, { [id]: address });
        const had = (await this.settings()).automaticRecords.includes(record.id);
        if (own) {
            // Со своим адресом автозамена выключается: иначе панель вернула бы адрес ноды.
            await this.drop(KEYS.auto, [record.id, id]);
        } else if (had && id !== record.id) {
            await this.drop(KEYS.auto, [record.id]);
            await this.merge(KEYS.auto, { [id]: true });
        }
        this.cache = null;
    }

    /** Ручная замена: строка в событии ноды и сообщение в Telegram (раздел «Интеграции»). */
    private async traceManual(
        record: IWaveDnsRecord,
        address: string,
        node: IWaveDnsNodeRef | null,
        own: boolean,
        actor: null | string,
    ): Promise<void> {
        const linked = node ? [node] : record.nodes;
        for (const item of linked) {
            await this.note(item.uuid, record.id, {
                step: own ? 'dns_own' : 'dns_manual',
                tone: own ? 'info' : 'good',
                data: {
                    domain: record.name,
                    record: record.id,
                    from: record.content,
                    to: address,
                    node: item.name,
                },
            });
        }
        if (this.telegram.isOn('wave.dns_manual')) {
            this.telegram.enqueue(async () => {
                await this.telegram.send(
                    dnsChangedMessage({
                        source: 'manual',
                        custom: own,
                        domain: record.name,
                        provider: record.provider,
                        from: record.content,
                        to: address,
                        nodeName: node?.name ?? null,
                        user: actor,
                    }),
                );
            });
        }
    }

    private async log(
        record: IWaveDnsRecord,
        address: string,
        source: TWaveDnsSource,
        own: boolean,
        status: 'error' | 'partial' | 'success',
        nodeName: null | string,
        error: null | string,
        actor: null | string,
    ): Promise<void> {
        await this.prisma.waveDnsChange
            .create({
                data: {
                    provider: record.provider,
                    domain: record.name,
                    recordType: record.type,
                    fromAddress: record.content,
                    toAddress: address,
                    source,
                    custom: own,
                    status,
                    nodeName,
                    error: error?.slice(0, 500) ?? null,
                    actor,
                },
            })
            .catch((failure: unknown) => this.logger.warn(`DNS history: ${errorText(failure)}`));
    }

    /** Отпечаток подключённых DNS-аккаунтов: сменился — прочитанное раньше уже не про них. */
    private async scope(): Promise<string> {
        const parts: string[] = [];
        for (const provider of PROVIDERS) {
            parts.push(
                (await this.integrations.connected(provider))
                    ? await this.integrations.identity(provider)
                    : 'none',
            );
        }
        return parts.join('.');
    }

    private async load(): Promise<TLoaded> {
        const [nodes, hosts] = await Promise.all([
            this.prisma.nodes.findMany({ select: { uuid: true, name: true, address: true } }),
            this.prisma.hosts.findMany({
                select: { address: true, nodes: { select: { nodeUuid: true } } },
            }),
        ]);
        const names = hostDomains(
            hosts.map((host) => ({
                address: host.address,
                nodes: host.nodes.map((link) => link.nodeUuid),
            })),
        );
        const saved = asObject(await this.read(KEYS.links));
        const customMarks = asObject(await this.read(KEYS.custom));
        const learned: Record<string, string> = {};
        const records: IWaveDnsRecord[] = [];
        const domains: IWaveDnsDomain[] = [];
        const errors: string[] = [];

        for (const provider of PROVIDERS) {
            if (!(await this.integrations.connected(provider))) continue;
            try {
                const zones =
                    provider === 'cloudflare'
                        ? await this.pages('/zones')
                        : asList(
                              (
                                  await this.integrations.reg('service/get_list', {
                                      servtype: 'domain',
                                  })
                              ).services,
                          );
                for (const zoneRow of zones) {
                    const zone = String(zoneRow.name ?? zoneRow.dname ?? '').toLowerCase();
                    if (!zone) continue;
                    const zoneId = String(zoneRow.id ?? zone);
                    domains.push({
                        name: zone,
                        provider,
                        hosts: [...names.keys()].filter((name) => inZone(name, zone)),
                    });
                    const rows =
                        provider === 'cloudflare'
                            ? await this.pages(`/zones/${encodeURIComponent(zoneId)}/dns_records`)
                            : asList(
                                  (
                                      await this.integrations.reg('zone/get_resource_records', {
                                          domains: [{ dname: zone }],
                                      })
                                  ).domains,
                              ).flatMap((item) => asList(item.rrs));
                    for (const row of rows) {
                        const type = String(row.type ?? row.rectype ?? '').toUpperCase();
                        const subname = String(row.subname ?? '@');
                        const name =
                            provider === 'cloudflare'
                                ? String(row.name ?? '').toLowerCase()
                                : recordName(zone, subname);
                        const content = String(row.content ?? '');
                        const recordId = String(row.id ?? [subname, type, content].join(':'));
                        const id = [provider, zoneId, recordId].join('|');
                        const link = linkRecord({
                            type,
                            content,
                            explicit: names.get(name) ?? [],
                            saved: typeof saved[id] === 'string' ? (saved[id] as string) : null,
                            nodes,
                        });
                        if (link.learned) learned[id] = link.learned;
                        records.push({
                            id,
                            provider,
                            zone,
                            zoneId,
                            recordId,
                            name,
                            subname,
                            type,
                            content,
                            ttl: Number(row.ttl ?? 600),
                            nodes: nodes.filter((node) => link.nodes.includes(node.uuid)),
                            // Свой адрес держится, пока запись ведёт именно на него: поменяли у сервиса — отметка снимается.
                            custom:
                                isAddressRecord(type) && customMarks[id] === normalizeIp(content),
                        });
                    }
                }
            } catch (error) {
                this.logger.warn(`DNS ${provider}: ${errorText(error)}`);
                errors.push(
                    provider === 'cloudflare'
                        ? tl(
                              'Cloudflare: could not read zones or records. Check Zone Read and DNS Read.',
                              'Cloudflare: не удалось прочитать зоны или записи. Проверьте Zone Read и DNS Read.',
                          )
                        : tl(
                              'REG.RU: could not read domains or records. Check the API access.',
                              'REG.RU: не удалось прочитать домены или записи. Проверьте доступ к API.',
                          ),
                );
            }
        }
        // Узнанные по адресу связи запоминаем: запись останется при ноде, когда адрес ноды сменится.
        if (Object.keys(learned).length) await this.merge(KEYS.links, learned, true);
        return {
            domains,
            records,
            unmanaged: [...names.keys()].filter(
                (name) => !domains.some((domain) => domain.hosts.includes(name)),
            ),
            errors,
            checkedAt: new Date().toISOString(),
        };
    }

    /** Все страницы ответа Cloudflare (до 100 страниц по 100). */
    private async pages(path: string): Promise<Record<string, unknown>[]> {
        const all: Record<string, unknown>[] = [];
        for (let page = 1; page <= 100; page++) {
            const data = await this.integrations.request(
                'cloudflare',
                `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
            );
            if (data.success !== true)
                throw new BadRequestException(
                    tl(
                        'Cloudflare refused reading. Check Zone Read and DNS Read for the zones you need.',
                        'Cloudflare отклонил чтение. Проверьте Zone Read и DNS Read для нужных зон.',
                    ),
                );
            all.push(...asList(data.result));
            const total = Number(asObject(data.result_info).total_pages ?? 1);
            if (!Number.isFinite(total) || page >= total) return all;
        }
        throw new BadRequestException(
            tl(
                'Too many Cloudflare pages. Narrow the token access to the zones you need.',
                'Слишком много страниц Cloudflare. Сузьте доступ токена к нужным зонам.',
            ),
        );
    }

    private async read(key: string): Promise<unknown> {
        return (await this.prisma.waveSetting.findUnique({ where: { key } }))?.value ?? null;
    }

    /**
     * Добавить ключи в объект настройки одной командой SQL — правки двух процессов панели не затирают друг друга.
     * keep — уже записанные ключи главнее (узнанные связи не перебивают поставленные вручную).
     */
    private async merge(
        key: string,
        entries: Record<string, unknown>,
        keep = false,
    ): Promise<void> {
        if (!Object.keys(entries).length) return;
        const json = JSON.stringify(entries);
        if (keep) {
            await this.prisma.$executeRaw`
                INSERT INTO wave_settings (key, value, updated_at) VALUES (${key}, ${json}::jsonb, NOW())
                ON CONFLICT (key) DO UPDATE
                SET value = ${json}::jsonb || wave_settings.value, updated_at = NOW()`;
        } else {
            await this.prisma.$executeRaw`
                INSERT INTO wave_settings (key, value, updated_at) VALUES (${key}, ${json}::jsonb, NOW())
                ON CONFLICT (key) DO UPDATE
                SET value = wave_settings.value || ${json}::jsonb, updated_at = NOW()`;
        }
    }

    private async drop(key: string, names: string[]): Promise<void> {
        if (!names.length) return;
        await this.prisma.$executeRaw`
            UPDATE wave_settings SET value = value - ${names}::text[], updated_at = NOW()
            WHERE key = ${key}`;
    }
}

const changedText = () =>
    tl('The connection has changed. Refresh the list.', 'Подключение изменилось. Обновите список.');

export const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);
