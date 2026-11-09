import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';

import { lookup as dnsLookup } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/**
 * Wave: только публичные адреса. Панель ходит по чужим ссылкам (иконки провайдеров, страницы для ассистента) —
 * во внутреннюю сеть сервера (база, Redis, ноды по локальной сети, адрес метаданных облака) такие запросы не пускаем.
 */

/** IPv4 из последних 32 бит IPv6 («a00:1» или «10.0.0.1»). */
function embeddedIpv4(tail: string): null | string {
    if (isIP(tail) === 4) return tail;
    const groups = tail.split(':');
    if (groups.length !== 2 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
    const [high, low] = groups.map((group) => parseInt(group, 16)) as [number, number];
    return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

/** Литеральные адреса и имена внутренних сетей (без DNS): панель не должна ходить туда по чужой ссылке. */
export function isPrivateHost(host: string): boolean {
    let h = host
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');
    if (
        h === 'localhost' ||
        h.endsWith('.localhost') ||
        h.endsWith('.local') ||
        h.endsWith('.internal') ||
        h.endsWith('.home.arpa')
    ) {
        return true;
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
    if (mapped?.[1]) h = mapped[1];
    if (h.startsWith('::ffff:')) return true;
    const version = isIP(h);
    if (version === 4) {
        const [a, b, c] = h.split('.').map(Number) as [number, number, number];
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            // Групповые, зарезервированные и широковещательный.
            a >= 224 ||
            (a === 100 && b >= 64 && b <= 127) ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 192 && b === 0 && c === 0)
        );
    }
    if (version === 6) {
        // NAT64: внутри — адрес IPv4, проверяем его.
        if (h.startsWith('64:ff9b::')) {
            const inner = embeddedIpv4(h.slice('64:ff9b::'.length));
            return inner ? isPrivateHost(inner) : true;
        }
        return (
            h === '::' ||
            h === '::1' ||
            /^f[cd]/.test(h) ||
            /^fe[89ab]/.test(h) ||
            // Групповые.
            h.startsWith('ff')
        );
    }
    return false;
}

/** Каждый ответ DNS должен быть публичным: имя, ведущее на 10.0.0.1, не пройдёт. */
export async function resolvesToPublic(host: string): Promise<boolean> {
    if (isPrivateHost(host)) return false;
    if (isIP(host.replace(/^\[|\]$/g, ''))) return true;
    try {
        const addresses = await lookup(host, { all: true, verbatim: true });
        return addresses.length > 0 && addresses.every((item) => !isPrivateHost(item.address));
    } catch {
        return false;
    }
}

/** Код ошибки, когда имя сайта ведёт во внутреннюю сеть. */
export const PRIVATE_ADDRESS_CODE = 'EWAVEPRIVATE';

/**
 * lookup для http(s).request: адреса проверяются в момент соединения, поэтому имя нельзя подменить между
 * проверкой и запросом (DNS rebinding). Хоть один внутренний адрес в ответе DNS — соединения нет.
 */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses: LookupAddress[]) => {
        if (error) {
            callback(error, '', 0);
            return;
        }
        if (!addresses.length || addresses.some((item) => isPrivateHost(item.address))) {
            const denied = Object.assign(new Error(`${hostname}: internal address`), {
                code: PRIVATE_ADDRESS_CODE,
            });
            callback(denied, '', 0);
            return;
        }
        if (options.all) {
            callback(null, addresses);
            return;
        }
        const picked =
            (options.family ? addresses.find((item) => item.family === options.family) : null) ??
            addresses[0]!;
        callback(null, picked.address, picked.family);
    });
};
