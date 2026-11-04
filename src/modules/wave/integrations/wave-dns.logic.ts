import { isIP } from 'node:net';

import { normalizeIp } from '../nodes/wave-reserve.logic';

export { normalizeIp };

/**
 * Wave: правила DNS-записей без сети и базы — к какой ноде относится запись, в каком она состоянии, подходит ли
 * адрес записи. Проверяются отдельно тестами.
 */

export type TWaveDnsProvider = 'cloudflare' | 'regru';

export interface IWaveDnsNodeRef {
    address: string;
    name: string;
    uuid: string;
}

export interface IWaveDnsRecord {
    content: string;
    /** Адрес записи поставлен вручную (не адрес ноды): автозамена её не трогает. */
    custom: boolean;
    /** «провайдер|зона|запись» — у REG.RU номер записи включает её адрес. */
    id: string;
    name: string;
    nodes: IWaveDnsNodeRef[];
    provider: TWaveDnsProvider;
    recordId: string;
    subname: string;
    ttl: number;
    type: string;
    zone: string;
    zoneId: string;
}

/**
 * Состояние записи для списка: match — ведёт на адрес ноды; diff — у ноды другой адрес; custom — связана с нодой,
 * но адрес поставлен вручную (это не расхождение); linked — связана, но это не IP (CNAME и т. п.); free — без ноды.
 */
export type TWaveDnsState = 'custom' | 'diff' | 'free' | 'linked' | 'match';

export const isAddressRecord = (type: string) => type === 'A' || type === 'AAAA';

export function recordState(
    record: Pick<IWaveDnsRecord, 'content' | 'custom' | 'nodes' | 'type'>,
): TWaveDnsState {
    if (!record.nodes.length) return 'free';
    if (record.custom) return 'custom';
    const content = normalizeIp(record.content);
    if (record.nodes.some((node) => normalizeIp(node.address) === content)) return 'match';
    return isAddressRecord(record.type) ? 'diff' : 'linked';
}

/** Адрес подходит типу записи: IPv4 для A, IPv6 для AAAA. */
export const fitsRecord = (type: string, address: string) =>
    isIP(address.trim()) === (type === 'A' ? 4 : type === 'AAAA' ? 6 : -1);

/** Имя хоста в записи: «@» и пустое — сама зона. */
export const recordName = (zone: string, subname: string) =>
    subname === '@' || subname === '' ? zone : `${subname}.${zone}`;

/** Домен относится к зоне: совпадает с ней или её поддомен. */
export const inZone = (name: string, zone: string) => name === zone || name.endsWith(`.${zone}`);

/** Домены из адресов хостов Ремны (IP-адреса не в счёт) → ноды хостов. */
export function hostDomains(hosts: { address: string; nodes: string[] }[]): Map<string, string[]> {
    const result = new Map<string, string[]>();
    for (const host of hosts) {
        const name = host.address.trim().toLowerCase().replace(/\.$/, '');
        if (!name || isIP(name)) continue;
        result.set(name, [...new Set([...(result.get(name) ?? []), ...host.nodes])]);
    }
    return result;
}

/**
 * К каким нодам относится запись: сохранённая связь (её поставили вручную или узнали раньше) → ноды хоста с этим
 * доменом → единственная нода с тем же IP. learned — новая связь, которую стоит запомнить: тогда запись останется
 * при ноде, даже когда адрес ноды сменится.
 */
export function linkRecord(input: {
    content: string;
    explicit: string[];
    nodes: IWaveDnsNodeRef[];
    saved: null | string;
    type: string;
}): { learned: null | string; nodes: string[] } {
    if (input.saved) return { nodes: [input.saved], learned: null };
    if (input.explicit.length) return { nodes: input.explicit, learned: null };
    if (!isAddressRecord(input.type)) return { nodes: [], learned: null };
    const content = normalizeIp(input.content);
    const same = input.nodes.filter((node) => normalizeIp(node.address) === content);
    return same.length === 1
        ? { nodes: [same[0].uuid], learned: same[0].uuid }
        : { nodes: [], learned: null };
}

/** Секунды, через которые новый адрес увидят все: у Cloudflare TTL 1 — «авто», это 300 секунд. */
export const ttlSeconds = (provider: TWaveDnsProvider, ttl: number) =>
    provider === 'cloudflare' && ttl === 1 ? 300 : ttl;

/**
 * Что делать с записью, когда адрес ноды сменился с old на next (автозамена раз в минуту):
 * custom — вручную поставленный адрес не трогаем; already — запись уже на новом адресе; other — ведёт на
 * третий адрес (не старый и не новый); manual — автозамена у записи выключена; replace — заменить.
 */
export function autoStep(input: {
    automatic: boolean;
    next: string;
    old: string;
    record: Pick<IWaveDnsRecord, 'content' | 'custom' | 'nodes'>;
}): 'already' | 'custom' | 'manual' | 'other' | 'replace' {
    const content = normalizeIp(input.record.content);
    if (input.record.custom) return 'custom';
    if (content === normalizeIp(input.next)) return 'already';
    if (content !== normalizeIp(input.old)) return 'other';
    // У записи несколько нод с разными адресами — какой ставить, неясно: только вручную.
    const consistent = input.record.nodes.every(
        (node) => normalizeIp(node.address) === normalizeIp(input.next),
    );
    if (!input.automatic || !consistent) return 'manual';
    return 'replace';
}
