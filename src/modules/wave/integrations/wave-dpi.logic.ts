import { tl } from '../wave-language';

/**
 * Wave: правила DPI Checker без сети и базы — итог точки и проверки, цены, подсеть, ключ VLESS ноды из подписки.
 * Перенесено из nodeservice (dpi.service, subscription-keys) с теми же правилами доступности.
 */

export const asObject = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

/** Список из ответа: сам массив или он же под checks / pops / items / results / data. */
export function asItems(value: unknown): Record<string, unknown>[] {
    if (Array.isArray(value)) return value.map(asObject);
    const object = asObject(value);
    for (const key of ['checks', 'pops', 'items', 'results', 'data'])
        if (Array.isArray(object[key])) return (object[key] as unknown[]).map(asObject);
    return [];
}

export const toNumber = (value: unknown): null | number =>
    value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value))
        ? Number(value)
        : null;

export const DPI_LOCATIONS = ['russia', 'china', 'iran', 'turkmenistan'] as const;
export type TDpiLocation = (typeof DPI_LOCATIONS)[number];
export const isDpiLocation = (value: unknown): value is TDpiLocation =>
    typeof value === 'string' && (DPI_LOCATIONS as readonly string[]).includes(value);

/** Идёт: в очереди (pending) или выполняется (active; в старых ответах — running). */
export const DPI_RUNNING = new Set(['pending', 'active', 'running']);
export const DPI_FINISHED = new Set(['completed', 'failed', 'cancelled']);

/** «Нет денег», «неверный ключ» и подобное: повторять по расписанию бессмысленно — расписание останавливается. */
export const DPI_FATAL = new Set([
    'insufficient_balance',
    'invalid_api_key',
    'missing_api_key',
    'account_banned',
    'api_not_unlocked',
    'ip_not_allowed',
]);

export interface IDpiPoint {
    accessible: boolean | null;
    latency: null | number;
    location: string;
    popId: null | number;
    /** Перехвачен ли порт 80 по пути; null — неизвестно. */
    port80: boolean | null;
    reason: null | string;
    state: 'fail' | 'ok' | 'unknown';
    /** Сколько попыток с замедлением из скольких; null — режим без этих данных. */
    throttled: null | { of: number; ok: number };
    /** Сколько попыток TLS прошло из скольких. */
    tls: null | { of: number; ok: number };
}

const failReason = (code: string): null | string =>
    ({
        tls_handshake_failed: tl('Reset during the TLS handshake', 'Сброс при установке TLS'),
        connection_reset: tl('Connection reset', 'Соединение сброшено'),
        connection_refused: tl('The port is closed', 'Порт закрыт'),
        refused: tl('The port is closed', 'Порт закрыт'),
        timeout: tl('No response', 'Нет ответа'),
        dns_failed: tl('The address was not found', 'Адрес не нашёлся'),
    })[code] ?? null;

/**
 * Ответ одной точки. Reality отвечает сертификатом чужого сайта: сервис ставит accessible=false, хотя TLS проходит, —
 * это доступность, не блокировка; но только если TLS и правда прошёл (samples_tls_ok > 0). Прокси самой точки не
 * работал (proxy_dead, контрольный сайт недоступен, untestable) — точка не в счёт.
 */
export function dpiPoint(raw: Record<string, unknown>): IDpiPoint {
    const certOther = raw.error_code === 'tls_cert_other_name';
    const tlsOk = toNumber(raw.samples_tls_ok);
    const flag =
        typeof raw.accessible === 'boolean'
            ? raw.accessible
            : typeof raw.connected === 'boolean'
              ? raw.connected
              : typeof raw.reached === 'boolean'
                ? raw.reached
                : null;
    // Сертификат другого имени — норма для Reality, но открытость подтверждают только TLS-замеры: есть удачные —
    // открывается; замеров нет — точка не в счёт (не выдумываем ни «открывается», ни «нет»).
    const ok = flag === true || (flag === false && certOther && tlsOk !== null && tlsOk > 0);
    const realityUnmeasured = flag === false && certOther && tlsOk === null;
    const dead =
        raw.proxy_dead === true ||
        asObject(raw.control_check).accessible === false ||
        raw.untestable === true;
    const state: IDpiPoint['state'] = ok
        ? 'ok'
        : dead || flag === null || realityUnmeasured
          ? 'unknown'
          : 'fail';
    const samples = toNumber(raw.samples_total);
    const throttled = toNumber(raw.samples_throttled) ?? 0;
    const code = String(raw.error_code ?? raw.status ?? '');
    const reason =
        state === 'ok'
            ? certOther
                ? tl(
                      'A certificate of another name — normal for Reality',
                      'Сертификат другого имени — для Reality это норма',
                  )
                : throttled > 0
                  ? tl('Opens, but slowed down', 'Открывается, но с замедлением')
                  : null
            : state === 'unknown'
              ? dead
                  ? tl(
                        'The point itself has no link — not counted',
                        'Точка сама без связи — не в счёт',
                    )
                  : realityUnmeasured
                    ? tl(
                          'A certificate of another name (Reality), but no TLS samples — not counted',
                          'Сертификат другого имени (Reality), но TLS-замеров нет — не в счёт',
                      )
                    : tl('No answer yet', 'Ответа ещё нет')
              : (failReason(code) ??
                (raw.port_443_state === 'silent' || /curl exit 28/.test(String(raw.error ?? ''))
                    ? tl('No response', 'Нет ответа')
                    : raw.port_443_state === 'open' && samples && tlsOk === 0
                      ? tl('The port is open, TLS does not pass', 'Порт открыт, TLS не проходит')
                      : throttled > 0
                        ? tl('Slowed down', 'Замедление')
                        : tl('Does not open', 'Не открывается')));
    return {
        location: String(
            raw.pop_name ?? raw.region ?? raw.city ?? raw.location ?? raw.pop_id ?? '—',
        ),
        popId: toNumber(raw.pop_id),
        accessible: state === 'ok' ? true : state === 'fail' ? false : null,
        state,
        reason,
        // У VLESS задержка 0 — это неудача, а не мгновенный ответ.
        latency:
            toNumber(raw.ping_avg_ms) ??
            (toNumber(raw.latency_ms) || null) ??
            toNumber(raw.tcp_latency_ms),
        tls: samples ? { ok: tlsOk ?? 0, of: samples } : null,
        throttled: samples ? { ok: throttled, of: samples } : null,
        port80: typeof raw.port_80_hijacked === 'boolean' ? raw.port_80_hijacked : null,
    };
}

export interface IDpiCheck {
    completedAt: null | string;
    cost: null | number;
    createdAt: string;
    id: string;
    location: string;
    /** ip — по адресу; vpn — по ключу VLESS. */
    mode: string;
    /** Ход идущей проверки: сколько пар «адрес × точка» готово. */
    progress: null | { done: number; percent: number; total: number };
    /** Отменённая до начала проверка: деньги вернули. */
    refunded: boolean;
    results: IDpiPoint[];
    /** Откуда запущена — словами DPI Checker (api, web, bot, monitor…). */
    source: null | string;
    status: string;
    /** Сколько точек открыли; null — итога ещё нет. */
    success: null | number;
    total: number;
    /** Точек без связи — не в счёт итога. */
    unknown: number;
}

export function normalizeCheck(raw: Record<string, unknown>): IDpiCheck {
    const points = asItems(raw.results)
        .filter((row) => row.is_direct !== true)
        .map(dpiPoint);
    const status = String(raw.status ?? 'unknown');
    const progress = asObject(raw.progress);
    return {
        id: String(raw.id ?? raw.check_id ?? ''),
        mode: String(raw.check_type ?? raw.kind ?? 'ip'),
        status,
        createdAt: String(raw.created_at ?? raw.createdAt ?? ''),
        completedAt: typeof raw.completed_at === 'string' ? raw.completed_at : null,
        cost: toNumber(raw.usd_cost ?? raw.estimated_cost),
        refunded: status === 'cancelled',
        total: points.length || toNumber(raw.pop_count) || 0,
        success: points.length ? points.filter((point) => point.state === 'ok').length : null,
        unknown: points.filter((point) => point.state === 'unknown').length,
        progress:
            DPI_RUNNING.has(status) && toNumber(progress.total)
                ? {
                      done: toNumber(progress.done) ?? 0,
                      total: toNumber(progress.total) ?? 0,
                      percent: toNumber(progress.percent) ?? 0,
                  }
                : null,
        source: typeof raw.source === 'string' ? raw.source : null,
        location: typeof raw.location === 'string' && raw.location ? raw.location : 'russia',
        results: points,
    };
}

/**
 * Итог проверки словами для события и Telegram: «открывается в 7 из 9 точек», «не открывается ни в одной из 9»,
 * «нет данных» — если точки ответили, но все без связи (0 из 0 — это не «недоступна»).
 */
export function dpiVerdict(check: Pick<IDpiCheck, 'status' | 'success' | 'total' | 'unknown'>): {
    level: 'bad' | 'good' | 'none' | 'warn';
    text: string;
} {
    if (check.status === 'cancelled')
        return {
            level: 'none',
            text: tl('cancelled, the money returned', 'отменена, деньги вернули'),
        };
    if (check.status === 'failed')
        return { level: 'warn', text: tl('the check failed', 'проверка не удалась') };
    const known = check.success === null ? 0 : check.total - check.unknown;
    if (check.success === null || known <= 0)
        return { level: 'none', text: tl('no data', 'нет данных') };
    if (check.success === 0)
        return {
            level: 'bad',
            text: tl(
                `does not open at any of ${known} points`,
                `не открывается ни в одной из ${known} точек`,
            ),
        };
    if (check.success === known)
        return {
            level: 'good',
            text: tl(`opens at all ${known} points`, `открывается во всех ${known} точках`),
        };
    return {
        level: 'warn',
        text: tl(
            `opens at ${check.success} of ${known} points`,
            `открывается в ${check.success} из ${known} точек`,
        ),
    };
}

/**
 * Цены из /tariffs: {"locations":{"russia":{"ip":{"popPrice","resourcePrice"},"vpn":{…}}},"probe":{…}}. Нет нужных
 * чисел — null: цену назовёт оценка перед запуском.
 */
export function parsePrices(raw: unknown) {
    const russia = asObject(asObject(asObject(raw).locations).russia);
    const pick = (mode: string) => {
        const value = asObject(russia[mode]);
        const pop = toNumber(value.popPrice ?? value.pop_price);
        const resource = toNumber(value.resourcePrice ?? value.resource_price);
        return pop === null || resource === null ? null : { pop, resource };
    };
    const ip = pick('ip');
    const vpn = pick('vpn');
    return ip && vpn
        ? { ipPop: ip.pop, ipResource: ip.resource, vpnPop: vpn.pop, vpnResource: vpn.resource }
        : null;
}

/** Цена зонда подсети: фиксированная часть сразу и за гигабайт трафика по итогу. */
export function parseProbePrice(raw: unknown) {
    const probe = asObject(asObject(raw).probe);
    const fixed = toNumber(probe.fixed_usd);
    const perGb = toNumber(probe.traffic_usd_per_gb);
    return fixed === null || perGb === null ? null : { fixed, perGb };
}

/** Подсеть /24 адреса IPv4: «198.51.100.0/24». IPv6 и домены — null. */
export const subnet24 = (address: string) => {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(address.trim());
    return match ? `${match[1]}.${match[2]}.${match[3]}.0/24` : null;
};

// ── Ключ VLESS ноды из подписки служебного пользователя ─────────────────────────────

export interface IKeyHost {
    address: string;
    disabled: boolean;
    name: string;
    /** Ноды, на которые ведёт хост. */
    nodeUuids: string[];
    port: number;
    protocol: string;
    uuid: string;
}

/** Адрес, порт, протокол и имя (после «#») из ссылки подписки; не ссылка — null. */
export function parseLink(link: string) {
    try {
        const url = new URL(link);
        const port = Number(url.port);
        if (!url.hostname || !Number.isInteger(port) || port < 1) return null;
        return {
            protocol: url.protocol.replace(/:$/, ''),
            address: url.hostname.replace(/^\[|\]$/g, '').toLowerCase(),
            port,
            remark: decodeURIComponent(url.hash.replace(/^#/, '')),
        };
    } catch {
        return null;
    }
}

/**
 * Ссылка каждого хоста: сначала по адресу, порту, протоколу и имени; у оставшихся — по адресу и порту, если такая
 * свободная ссылка одна и других хостов на неё нет. Одну ссылку два хоста не получат.
 */
export function matchLinks(hosts: IKeyHost[], links: string[]): Map<string, string> {
    const parsed = links.map((link) => ({ link, at: parseLink(link) }));
    const used = new Set<number>();
    const same = (host: IKeyHost, index: number) => {
        const at = parsed[index]?.at;
        return Boolean(
            at &&
            at.protocol === host.protocol &&
            at.address === host.address.toLowerCase() &&
            at.port === host.port,
        );
    };
    const chosen = hosts.map((host) => {
        const index = parsed.findIndex(
            (item, k) => !used.has(k) && same(host, k) && item.at?.remark === host.name,
        );
        if (index >= 0) used.add(index);
        return index;
    });
    const rest = hosts.flatMap((_, k) => (chosen[k] === -1 ? [k] : []));
    for (const k of rest) {
        const loose = parsed.flatMap((_, index) =>
            !used.has(index) && same(hosts[k], index) ? [index] : [],
        );
        const index = loose.length === 1 ? loose[0] : -1;
        if (index < 0 || rest.some((r) => r !== k && chosen[r] === -1 && same(hosts[r], index)))
            continue;
        chosen[k] = index;
        used.add(index);
    }
    const result = new Map<string, string>();
    hosts.forEach((host, k) => {
        const link = parsed[chosen[k]]?.link;
        if (link) result.set(host.uuid, link);
    });
    return result;
}

/** Ключ для показа: идентификатор пользователя скрыт, остальное как есть. */
export const maskKey = (link: string) =>
    link.replace(/^(\w+:\/\/)([^@]{0,4})[^@]*?([^@]{4})@/, '$1$2…$3@');

export type TNodeKey =
    | {
          host: { address: string; name: string; port: number; uuid: string };
          link: string;
          ok: true;
          shared: boolean;
      }
    /** ipOnly — у ноды нет хоста с VLESS: ключа для неё не бывает, только режим IP. */
    | { ipOnly?: true; ok: false; reason: string };

/**
 * Ключ VLESS для ноды из подписки пользователя: включённый хост ноды с VLESS, ссылка на который есть в подписке, —
 * сначала хост только этой ноды. Нет — причина словами.
 */
export function nodeKey(
    nodeUuid: string,
    hosts: IKeyHost[],
    links: Map<string, string>,
    username: string,
): TNodeKey {
    const own = hosts.filter(
        (host) => host.nodeUuids.includes(nodeUuid) && host.protocol === 'vless',
    );
    if (!own.length)
        return {
            ok: false,
            ipOnly: true,
            reason: tl(
                'No VLESS host leads to this node — check it by IP.',
                'Ни один хост с VLESS не ведёт на эту ноду — проверяйте её по IP.',
            ),
        };
    const enabled = own.filter((host) => !host.disabled);
    if (!enabled.length)
        return {
            ok: false,
            reason: tl(
                'The hosts of the node are disabled — they are not in the subscription. Paste a key by hand.',
                'Хосты ноды отключены — в подписке их нет. Вставьте ключ вручную.',
            ),
        };
    const pick = (list: IKeyHost[]) => list.find((host) => links.has(host.uuid));
    const host = pick(enabled.filter((item) => item.nodeUuids.length === 1)) ?? pick(enabled);
    if (!host)
        return {
            ok: false,
            reason: tl(
                `The node hosts are not in the subscription of «${username}» — give the user a squad with this node.`,
                `Хостов ноды нет в подписке «${username}» — дайте пользователю сквад с этой нодой.`,
            ),
        };
    return {
        ok: true,
        host: { uuid: host.uuid, name: host.name, address: host.address, port: host.port },
        shared: host.nodeUuids.length > 1,
        link: links.get(host.uuid) as string,
    };
}

/**
 * На какие ноды ведёт хост: его адрес (или IP, в которые он разрешается) — адрес ноды; иначе ноды, указанные у
 * хоста; иначе единственная нода, на которой включено подключение хоста. Иначе — никуда (неясно).
 */
export function hostNodes(input: {
    /** Адрес хоста и IP его домена. */
    addresses: string[];
    explicit: string[];
    nodes: { address: string; uuid: string }[];
    serving: string[];
}): string[] {
    const addresses = new Set(input.addresses.map((value) => value.trim().toLowerCase()));
    const byAddress = input.nodes.filter((node) =>
        addresses.has(node.address.trim().toLowerCase()),
    );
    if (byAddress.length) return byAddress.map((node) => node.uuid);
    if (input.explicit.length) return input.explicit;
    return input.serving.length === 1 ? input.serving : [];
}
