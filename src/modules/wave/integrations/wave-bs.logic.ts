import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { z } from 'zod';

import { tl } from '../wave-language';

/**
 * Wave: BS Checker — чистые правила без сети и базы: точки проверки, цель, разбор итога, правила выходов аренды и
 * серверов точек WebSocket, что изменилось, итог проверки серверов точкой. Ответы сервиса разбираются safeParse:
 * незнакомый вид — «формат изменился», а не английский текст разбора в окне.
 */

export const asObject = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};

const finite = (value: unknown): null | number =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

// ── Точки проверки и баланс ─────────────────────────────────────────────────────────

/** Точка проверки — оператор в округе с режимом белого списка: op_key «mts|цфо|on». */
export const bsUnitSchema = z.object({
    op_key: z.string(),
    operator: z.string(),
    name: z.string(),
    region: z.string(),
    region_code: z.string().default(''),
    dpi: z.string().transform((value) => (value === 'on' || value === 'off' ? value : 'unknown')),
    channel_state: z.string(),
    probeable: z.boolean(),
});
export type TBsUnit = z.infer<typeof bsUnitSchema>;

/** Точки по одной: незнакомая точка пропускается и считается, остальные видны. */
export function unitsOf(raw: unknown): { unreadable: number; units: TBsUnit[] } {
    const list = Array.isArray(asObject(raw).units) ? (asObject(raw).units as unknown[]) : [];
    const units: TBsUnit[] = [];
    for (const item of list) {
        const parsed = bsUnitSchema.safeParse(item);
        if (parsed.success) units.push(parsed.data);
    }
    return { units, unreadable: list.length - units.length };
}

export interface IBsAccount {
    balanceCredits: number;
    bonusCredits: number;
    tier: string;
    tierExpiresAt: null | string;
    totalCredits: number;
}

/** Баланс аккаунта: секрет вебхука и прочее из ответа не уходит дальше. null — вид ответа незнаком. */
export function accountOf(raw: unknown): IBsAccount | null {
    const data = asObject(raw);
    const balance = finite(data.balance_credits);
    const bonus = finite(data.bonus_credits);
    const total = finite(data.balance_total);
    if (balance === null || bonus === null || total === null || typeof data.tier !== 'string')
        return null;
    return {
        balanceCredits: balance,
        bonusCredits: bonus,
        totalCredits: total,
        tier: data.tier,
        tierExpiresAt: typeof data.tier_expires_at === 'string' ? data.tier_expires_at : null,
    };
}

// ── Цель проверки ───────────────────────────────────────────────────────────────────

/** Публичный ли IP: частные, служебные, документационные и многоадресные сети BS Checker не проверяет. */
export function publicIp(address: string): boolean {
    const version = isIP(address);
    if (version === 4) {
        const [a, b, c] = address.split('.').map(Number);
        if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
        if (a === 100 && b >= 64 && b <= 127) return false;
        if (a === 169 && b === 254) return false;
        if (a === 172 && b >= 16 && b <= 31) return false;
        if (a === 192 && b === 168) return false;
        if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
        if (a === 198 && (b === 18 || b === 19)) return false;
        if (a === 198 && b === 51 && c === 100) return false;
        if (a === 203 && b === 0 && c === 113) return false;
        return true;
    }
    if (version === 6) {
        const value = address.toLowerCase();
        if (value === '::' || value === '::1') return false;
        if (/^f[cd]/.test(value) || /^fe[89ab]/.test(value) || value.startsWith('ff')) return false;
        if (value.startsWith('2001:db8') || value.startsWith('2001:0db8')) return false;
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
        if (mapped) return publicIp(mapped[1]);
        return true;
    }
    return false;
}

/**
 * Адрес цели как его поймёт сервис: публичный IP или домен (punycode, без протокола, пути и порта). null — ни то,
 * ни другое: URL, «host:port», localhost, частный адрес.
 */
export function cleanHost(raw: string): null | string {
    const trimmed = raw.trim().replace(/^\[(.*)\]$/, '$1');
    if (!trimmed || trimmed.length > 253) return null;
    if (isIP(trimmed)) return publicIp(trimmed) ? trimmed.toLowerCase() : null;
    // Только буквы, цифры, точка и дефис: domainToASCII молча отрезает путь и порт («a.ru/x» → «a.ru»).
    if (!/^[\p{L}\p{N}.-]+$/u.test(trimmed)) return null;
    const host = domainToASCII(trimmed).toLowerCase();
    const labels = host.split('.');
    const valid =
        host.length > 0 &&
        host.length <= 253 &&
        labels.length >= 2 &&
        labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
        /[a-z]/.test(labels[labels.length - 1]) &&
        !/\.(?:localhost|local|internal|lan|home|arpa)$/.test(host);
    return valid ? host : null;
}

export const targetOf = (host: string, port: number) =>
    `${host.includes(':') ? `[${host}]` : host}:${port}`;

export interface IBsProbeBody {
    dpi: 'any';
    operators: string[];
    probes: { icmp: boolean; sni: boolean; tcp: boolean };
    sni_hosts?: string[];
    target: string;
}

/** Тело проверки. Точки перечислены явно — фильтр «любые», иначе сервис отсеет точки без белого списка. */
export function probeBody(input: {
    host: string;
    icmp: boolean;
    operators: string[];
    port: number;
    sniHost: null | string;
    tcp: boolean;
}): IBsProbeBody {
    return {
        target: targetOf(input.host, input.port),
        operators: [...new Set(input.operators)],
        probes: { tcp: input.tcp, icmp: input.icmp, sni: !!input.sniHost },
        ...(input.sniHost ? { sni_hosts: [input.sniHost] } : {}),
        dpi: 'any',
    };
}

// ── Итог проверки ───────────────────────────────────────────────────────────────────

export interface IBsRow {
    dnsFail: boolean;
    /** on — белый список включён; off — нет; иначе неизвестно. */
    dpi: string;
    error: null | string;
    icmp: boolean | null;
    latency: null | number;
    operator: string;
    region: string;
    /** true — все имена SNI прошли; false — хотя бы одно нет; null — нет данных. */
    sni: boolean | null;
    tcp: boolean | null;
    tcpIsTls: boolean;
    unit: string;
}

const SNI_BOOL = ['ok', 'success', 'passed', 'accessible', 'reachable', 'handshake_ok', 'tls_ok'];
const SNI_WORD = ['verdict', 'status', 'result'];
const SNI_GOOD = new Set(['ok', 'pass', 'passed', 'success', 'reachable', 'accessible', 'open']);
const SNI_BAD = new Set([
    'fail',
    'failed',
    'blocked',
    'reset',
    'timeout',
    'error',
    'unreachable',
    'closed',
]);

const sniOne = (item: unknown): boolean | null => {
    const value = asObject(item);
    if (!Object.keys(value).length) return null;
    for (const key of SNI_BOOL) if (typeof value[key] === 'boolean') return value[key] as boolean;
    for (const key of SNI_WORD) {
        const word = value[key];
        if (typeof word !== 'string') continue;
        const normalized = word.trim().toLowerCase();
        if (SNI_GOOD.has(normalized)) return true;
        if (SNI_BAD.has(normalized)) return false;
    }
    return null;
};

/**
 * Итог SNI точки. Вид элемента сервис не описывает — читаем осторожно: логическое поле успеха под привычным
 * именем или слово-итог. Не узнали — null («нет данных»), а не выдуманный «прошёл» или «не прошёл».
 */
export function sniOutcome(value: unknown): boolean | null {
    const items = Array.isArray(value) ? value : Object.keys(asObject(value)).length ? [value] : [];
    if (!items.length) return null;
    const known = items.map(sniOne).filter((item): item is boolean => item !== null);
    if (!known.length) return null;
    if (known.includes(false)) return false;
    return known.length === items.length ? true : null;
}

/** Имена полей элемента SNI (без значений) — для журнала сервера, когда вид не узнан. */
export function sniShape(value: unknown): string[] {
    const first: unknown = Array.isArray(value) ? value[0] : value;
    return Object.keys(asObject(first)).slice(0, 20);
}

export interface IBsProbeResult {
    cost: null | number;
    outcome: string;
    refunded: null | number;
    rows: IBsRow[];
    skipped: number;
    /** Ответ SNI, который не узнали: имена полей для журнала сервера. */
    unknownSni: string[];
}

/** Ответ платной проверки → строки по точкам. ok ноги — «проба выполнена», доступность — по TCP и ICMP. */
export function parseProbe(raw: unknown): IBsProbeResult {
    const answer = asObject(raw);
    const rows: IBsRow[] = [];
    let unknownSni: string[] = [];
    const ms = (value: unknown) => {
        const number = finite(value);
        return number === null ? null : Math.round(number);
    };
    for (const target of Object.values(asObject(answer.by_target)))
        for (const [unit, value] of Object.entries(asObject(asObject(target).by_operator))) {
            const leg = asObject(value);
            const tcp = asObject(leg.tcp);
            const icmp = asObject(leg.icmp);
            const sni = sniOutcome(leg.sni);
            if (sni === null && leg.sni !== undefined && leg.sni !== null && !unknownSni.length)
                unknownSni = sniShape(leg.sni);
            const error =
                typeof tcp.error === 'string'
                    ? tcp.error
                    : typeof leg.error === 'string'
                      ? leg.error
                      : null;
            rows.push({
                unit,
                operator: String(leg.operator ?? unit),
                region: String(leg.region ?? ''),
                dpi: String(leg.dpi ?? ''),
                tcp: typeof tcp.ok === 'boolean' ? tcp.ok : null,
                icmp: typeof icmp.ok === 'boolean' ? icmp.ok : null,
                tcpIsTls: leg.tcp_is_tls === true,
                sni,
                latency: ms(tcp.latency_ms) ?? ms(icmp.rtt_avg_ms) ?? ms(icmp.latency_ms),
                dnsFail: leg.dns_fail === true,
                error: error ? error.slice(0, 160) : null,
            });
        }
    const skipped = ['skipped', 'skipped_dpi_off', 'skipped_unavailable'].reduce(
        (sum, key) => sum + (Array.isArray(answer[key]) ? (answer[key] as unknown[]).length : 0),
        0,
    );
    return {
        rows,
        skipped,
        outcome: typeof answer.outcome === 'string' ? answer.outcome : '',
        cost: finite(answer.cost_credits),
        refunded: finite(answer.refunded),
        unknownSni,
    };
}

/**
 * Открылась ли точка для VPN: решает TCP (пинг без TCP клиенту не поможет); TCP не проверяли — ICMP; SNI с выбранным
 * именем не прошёл — не открылась. null — замеров нет. (В nodeservice хватало ответа на пинг — это вводило в
 * заблуждение: «пропускает», хотя TCP рвётся.)
 */
export const rowOpen = (row: Pick<IBsRow, 'icmp' | 'sni' | 'tcp'>): boolean | null => {
    if (row.sni === false) return false;
    if (row.tcp !== null) return row.tcp;
    return row.icmp;
};

export interface IBsVerdict {
    known: number;
    level: 'bad' | 'good' | 'none' | 'warn';
    open: number;
    text: string;
    /** Только точки с белым списком: они и решают, увидят ли ноду мобильные клиенты. */
    whitelist: { known: number; open: number };
}

/** Итог словами: по точкам с белым списком, если они были, иначе по всем. Нет замеров — «нет данных». */
export function bsVerdict(rows: IBsRow[]): IBsVerdict {
    const count = (list: IBsRow[]) => {
        const states = list.map(rowOpen).filter((state): state is boolean => state !== null);
        return { known: states.length, open: states.filter(Boolean).length };
    };
    const all = count(rows);
    const whitelist = count(rows.filter((row) => row.dpi === 'on'));
    const base = whitelist.known ? whitelist : all;
    if (!base.known) return { ...all, whitelist, level: 'none', text: tl('no data', 'нет данных') };
    const level = base.open === base.known ? 'good' : base.open === 0 ? 'bad' : 'warn';
    const text = whitelist.known
        ? tl(
              `the whitelist lets the node through at ${base.open} of ${base.known} points`,
              `белый список пропускает ноду в ${base.open} из ${base.known} точек`,
          )
        : tl(
              `opens at ${base.open} of ${base.known} points`,
              `открывается в ${base.open} из ${base.known} точек`,
          );
    return { ...all, whitelist, level, text };
}

// ── Точки аренды и WebSocket ────────────────────────────────────────────────────────

/** Номер точки у сервиса: только буквы, цифры, «-» и «_» — иначе в путь запроса ничего не подставляем. */
export const validPointId = (id: string) => /^[a-zA-Z0-9_-]{1,80}$/.test(id);

export const bsRentalTargetSchema = z.object({
    host: z.string().trim().min(3).max(253),
    port: z.number().int().min(1).max(65535),
    weight: z.number().int().min(1).max(256).default(1),
    backup: z.boolean().default(false),
});
export type TBsRentalTarget = z.infer<typeof bsRentalTargetSchema>;

export const bsRentalSchema = z.object({
    id: z.union([z.string(), z.number()]).transform(String),
    endpoint: z.string(),
    proto: z.enum(['tcp', 'udp']),
    status: z.string(),
    label: z.string().nullable().optional(),
    note: z.string().nullable().optional(),
    expires_at: z.string().nullable(),
    tier: z.object({ code: z.string(), label: z.string() }).nullable().optional(),
    targets: z.array(bsRentalTargetSchema),
    traffic: z.object({
        unlimited: z.boolean(),
        quota_gb: z.number().nullable(),
        used_gb: z.number(),
        left_gb: z.number().nullable(),
        used_pct: z.number().nullable(),
    }),
    config: z.object({
        desired_version: z.number(),
        applied_version: z.number(),
        in_sync: z.boolean(),
        node_online: z.boolean(),
    }),
    health: z.object({
        up: z.boolean().nullable(),
        active: z.string().nullable(),
        checked_at: z.string().nullable(),
        primary_rtt_ms: z.number().nullable().optional(),
        backup_rtt_ms: z.number().nullable().optional(),
    }),
    can_check: z.boolean(),
});
export type TBsRental = z.infer<typeof bsRentalSchema>;

export const bsRentalCheckSchema = z.object({
    id: z.union([z.string(), z.number()]).transform(String),
    status: z.string(),
    results: z
        .array(
            z.object({
                role: z.string().default('primary'),
                ip: z.string(),
                port: z.number(),
                backup: z.boolean().default(false),
                ok: z.boolean().nullable().default(null),
                rtt_ms: z.number().nullable().optional(),
                err: z.string().nullable().optional(),
                text: z.string().nullable().optional(),
            }),
        )
        .default([]),
});
export type TBsRentalCheck = z.infer<typeof bsRentalCheckSchema>;

export const bsWsExitSchema = z.object({
    host: z.string(),
    ip: z.string().nullable().optional(),
    port: z.number(),
    weight: z.number().nullable().optional(),
    max_connections: z.number().nullable().optional(),
    backup: z.boolean().default(false),
    enabled: z.boolean().default(true),
    /** up | degraded | down | disabled | unknown */
    state: z.string().nullable().optional(),
    since: z.string().nullable().optional(),
    hint: z.string().nullable().optional(),
});

export const bsWsSchema = z.object({
    id: z.union([z.string(), z.number()]).transform(String),
    name: z.string(),
    label: z.string().nullable().optional(),
    address: z.string().nullable().optional(),
    /** pending | waiting | active | expired | admin | maintenance | gone | released */
    state: z.string(),
    tier: z.object({ code: z.string(), label: z.string() }).nullable().optional(),
    mbit: z.number().nullable().optional(),
    traffic: z.object({ used_gb: z.number().nullable().optional() }).nullable().optional(),
    starts_at: z.string().nullable().optional(),
    expires_at: z.string().nullable().optional(),
    delete_at: z.string().nullable().optional(),
    autorenew: z
        .object({ enabled: z.boolean(), days: z.number().nullable().optional() })
        .nullable()
        .optional(),
    applied: z.boolean().nullable().optional(),
    ready: z.boolean().nullable().optional(),
    issue: z.string().nullable().optional(),
    balancing: z.string().nullable().optional(),
    health_check: z.string().nullable().optional(),
    exits: z.array(bsWsExitSchema).default([]),
    /** Адреса моста: порт ноды открывать только им. */
    bridges: z.array(z.string()).default([]),
    bridges_changed_at: z.string().nullable().optional(),
    cert: z
        .object({
            issued: z.union([z.string(), z.boolean()]).nullable().optional(),
            expires_at: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
});
export type TBsWs = z.infer<typeof bsWsSchema>;

const commandsSchema = z.union([
    z.string(),
    z.looseObject({
        nftables: z.string().nullable().optional(),
        ufw: z.string().nullable().optional(),
        firewalld: z.string().nullable().optional(),
        outside: z.string().nullable().optional(),
    }),
]);

/**
 * Настройки подключения точки WebSocket — секреты (путь работает как пароль, в inbound — ключ сертификата). Кроме
 * разобранных полей, сохраняем и незнакомые: «только разрешить порт», мультиплексирование, inbound по портам —
 * панель показывает всё, что прислал сервис.
 */
export const bsWsConnectSchema = z.looseObject({
    id: z.union([z.string(), z.number()]).transform(String),
    name: z.string(),
    address: z.string().nullable().optional(),
    host: z
        .looseObject({
            address: z.string().nullable().optional(),
            port: z.number().nullable().optional(),
            security: z.string().nullable().optional(),
            network: z.string().nullable().optional(),
            sni: z.string().nullable().optional(),
            host: z.string().nullable().optional(),
            path: z.string().nullable().optional(),
            alpn: z
                .union([z.string(), z.array(z.string())])
                .nullable()
                .optional(),
            fingerprint: z.string().nullable().optional(),
            mux: z.unknown().optional(),
        })
        .nullable()
        .optional(),
    inbound_ready: z.boolean().nullable().optional(),
    inbound_wait: z.string().nullable().optional(),
    inbound_port: z.number().nullable().optional(),
    inbound: z.unknown().optional(),
    inbound_by_port: z.unknown().optional(),
    bridges: z.array(z.string()).default([]),
    firewall: z
        .looseObject({
            ips: z.array(z.string()).default([]),
            by_port: z
                .array(
                    z.looseObject({
                        port: z.number(),
                        ufw: z.string().nullable().optional(),
                        nftables: z.string().nullable().optional(),
                        check: commandsSchema.nullable().optional(),
                        rollback: commandsSchema.nullable().optional(),
                        allow: commandsSchema.nullable().optional(),
                    }),
                )
                .default([]),
        })
        .nullable()
        .optional(),
    cert: z
        .looseObject({
            issued: z.union([z.string(), z.boolean()]).nullable().optional(),
            expires_at: z.string().nullable().optional(),
            names: z.array(z.string()).nullable().optional(),
        })
        .nullable()
        .optional(),
});

export interface IBsWsExitInput {
    backup: boolean;
    enabled: boolean;
    host: string;
    max_connections: null | number;
    port: number;
    weight: number;
}

/** Ключ строки выхода: регистр и скобки IPv6 не важны. */
export const exitKey = (row: { host: string; port: number }) =>
    `${row.host
        .trim()
        .toLowerCase()
        .replace(/^\[(.*)\]$/, '$1')}:${row.port}`;

/** Правила выходов аренды: TCP — 1–3 основных и до 2 резервных; UDP — 1 основной и до 1 резервного; без повторов. */
export function rentalProblem(proto: string, targets: TBsRentalTarget[]): null | string {
    const primary = targets.filter((target) => !target.backup).length;
    const backup = targets.length - primary;
    const tcp = proto === 'tcp';
    if (primary < 1 || primary > (tcp ? 3 : 1) || backup > (tcp ? 2 : 1))
        return tcp
            ? tl(
                  'TCP: 1–3 main and up to 2 backup addresses.',
                  'TCP: 1–3 основных и до 2 резервных адресов.',
              )
            : tl(
                  'UDP: 1 main and up to 1 backup address.',
                  'UDP: 1 основной и до 1 резервного адреса.',
              );
    if (new Set(targets.map(exitKey)).size !== targets.length)
        return tl('Addresses must not repeat.', 'Адреса не должны повторяться.');
    return null;
}

/** Правила серверов точки WebSocket: нужен включённый основной; при закреплении — без запасных; не порт 22; без повторов. */
export function wsProblem(exits: IBsWsExitInput[], balancing: null | string): null | string {
    if (!exits.some((exit) => exit.enabled && !exit.backup))
        return tl(
            'At least one enabled main server is needed.',
            'Нужен хотя бы один включённый основной сервер.',
        );
    if (balancing === 'sticky' && exits.some((exit) => exit.backup))
        return tl(
            'When clients stick to a server, backups are not used — remove them or choose distribution by weight.',
            'При закреплении клиентов за сервером запасные не используются — уберите их или выберите распределение по весу.',
        );
    if (exits.some((exit) => exit.port === 22))
        return tl('Port 22 cannot be a point server.', 'Порт 22 нельзя указать сервером точки.');
    if (new Set(exits.map(exitKey)).size !== exits.length)
        return tl('Servers must not repeat.', 'Серверы не должны повторяться.');
    return null;
}

/** Текущие серверы точки в виде ввода — для «было» и для сверки, не поменял ли их кто-то ещё. */
export const wsInputOf = (ws: TBsWs): IBsWsExitInput[] =>
    ws.exits.map((exit) => ({
        host: exit.host,
        port: exit.port,
        weight: exit.weight ?? 1,
        max_connections: exit.max_connections ?? null,
        backup: exit.backup,
        enabled: exit.enabled,
    }));

interface IDiffRow {
    backup?: boolean;
    enabled?: boolean;
    host: string;
    max_connections?: null | number;
    port: number;
    weight?: null | number;
}

/** Списки равны по содержанию (порядок важен: у аренды первый основной — главный). Лимит подключений — тоже. */
export function sameExits(left: IDiffRow[], right: IDiffRow[]): boolean {
    const norm = (list: IDiffRow[]) =>
        list.map((row) =>
            [
                exitKey(row),
                row.weight ?? 1,
                !!row.backup,
                row.enabled ?? true,
                row.max_connections ?? null,
            ].join('|'),
        );
    return JSON.stringify(norm(left)) === JSON.stringify(norm(right));
}

/**
 * Переключение ноды на резервный IP: выходы со старым адресом — на новый; порт, вес, роль и лимит — как были. Если
 * выход с новым адресом и тем же портом уже есть, две строки сливаются в одну (иначе сервис отклонит повтор, и мост
 * останется на мёртвом адресе): основной важнее запасного, включённый — выключенного, вес и лимит — больший.
 */
export function swapExitHost<T extends IDiffRow>(rows: T[], from: string, to: string): T[] {
    const old = exitKey({ host: from, port: 0 });
    const out: T[] = [];
    for (const row of rows) {
        const next = exitKey({ host: row.host, port: 0 }) === old ? { ...row, host: to } : row;
        const twin = out.findIndex((item) => exitKey(item) === exitKey(next));
        if (twin < 0) {
            out.push(next);
            continue;
        }
        const kept = out[twin];
        const merged: IDiffRow = { ...kept, backup: !!kept.backup && !!next.backup };
        if ('weight' in kept) merged.weight = Math.max(kept.weight ?? 1, next.weight ?? 1);
        if ('enabled' in kept) merged.enabled = (kept.enabled ?? true) || (next.enabled ?? true);
        if ('max_connections' in kept)
            merged.max_connections =
                kept.max_connections == null || next.max_connections == null
                    ? null
                    : Math.max(kept.max_connections, next.max_connections);
        out[twin] = merged as T;
    }
    return out;
}

/** Что изменилось: добавлено, убрано, поменяли вес, роль или включённость. */
export function exitsDiff(before: IDiffRow[], after: IDiffRow[]) {
    const label = (row: IDiffRow) =>
        `${exitKey(row)}${row.backup ? tl(' (backup)', ' (запасной)') : ''}`;
    const old = new Map(before.map((row) => [exitKey(row), row]));
    const next = new Map(after.map((row) => [exitKey(row), row]));
    const added = after.filter((row) => !old.has(exitKey(row))).map(label);
    const removed = before.filter((row) => !next.has(exitKey(row))).map(label);
    const changed = after.flatMap((row) => {
        const previous = old.get(exitKey(row));
        if (!previous) return [];
        const parts: string[] = [];
        if ((previous.weight ?? 1) !== (row.weight ?? 1))
            parts.push(
                tl(
                    `weight ${previous.weight ?? 1} → ${row.weight ?? 1}`,
                    `вес ${previous.weight ?? 1} → ${row.weight ?? 1}`,
                ),
            );
        if (!!previous.backup !== !!row.backup)
            parts.push(
                row.backup
                    ? tl('became backup', 'стал запасным')
                    : tl('became main', 'стал основным'),
            );
        if ((previous.enabled ?? true) !== (row.enabled ?? true))
            parts.push(row.enabled ? tl('enabled', 'включён') : tl('disabled', 'выключен'));
        const limit = (value: null | number | undefined) =>
            value == null ? tl('no limit', 'без лимита') : String(value);
        if ((previous.max_connections ?? null) !== (row.max_connections ?? null))
            parts.push(
                tl(
                    `limit ${limit(previous.max_connections)} → ${limit(row.max_connections)}`,
                    `лимит ${limit(previous.max_connections)} → ${limit(row.max_connections)}`,
                ),
            );
        return parts.length ? [`${exitKey(row)}: ${parts.join(', ')}`] : [];
    });
    return { added, removed, changed };
}

/** Одна строка: «добавлен …; убран …; …». */
export function diffText(diff: { added: string[]; changed: string[]; removed: string[] }) {
    const parts = [
        ...(diff.added.length ? [`${tl('added', 'добавлен')} ${diff.added.join(', ')}`] : []),
        ...(diff.removed.length ? [`${tl('removed', 'убран')} ${diff.removed.join(', ')}`] : []),
        ...diff.changed,
    ];
    return parts.length ? parts.join('; ') : null;
}

export interface IBsWsVerify {
    applied: boolean | null;
    done: boolean;
    exits: { backup: boolean; hint: null | string; host: string; port: number; state: string }[];
    failing: string[];
    pending: number;
    total: number;
    working: number;
}

/**
 * Итог проверки серверов точкой: считаются только включённые. Готово, когда ни у одного нет «неизвестно» и точка
 * применила изменение. С панели порт ноды не проверить — он открыт только адресам моста.
 */
export function wsVerifyOf(ws: TBsWs): IBsWsVerify {
    const on = ws.exits.filter((exit) => exit.enabled);
    const state = (exit: (typeof on)[number]) => exit.state ?? 'unknown';
    const failing = on.filter((exit) => state(exit) === 'down').map(exitKey);
    const pending = on.filter((exit) => state(exit) === 'unknown').length;
    const working = on.filter((exit) => ['up', 'degraded'].includes(state(exit))).length;
    return {
        done: pending === 0 && ws.applied !== false,
        applied: ws.applied ?? null,
        total: on.length,
        working,
        pending,
        failing,
        exits: on.map((exit) => ({
            host: exit.host,
            port: exit.port,
            backup: exit.backup,
            state: state(exit),
            hint: exit.hint ?? null,
        })),
    };
}

/** Подпись итога для «записан ли уже такой итог»: ok или fail:<список по порядку>. */
export const verifySign = (failing: string[]) =>
    failing.length ? `fail:${[...failing].sort().join(',')}` : 'ok';

/** Подключение ноды для проверки: тег, протокол, защита, транспорт, порт и имена SNI из Reality или TLS. */
export interface IBsConnection {
    names: string[];
    network: null | string;
    port: number;
    protocol: string;
    security: null | string;
    tag: string;
}

/** Имена SNI inbound: Reality — serverNames, TLS — serverName. */
export function inboundNames(rawInbound: unknown): string[] {
    const stream = asObject(asObject(rawInbound).streamSettings);
    const reality = asObject(stream.realitySettings);
    const tls = asObject(stream.tlsSettings);
    const names = [
        ...(Array.isArray(reality.serverNames) ? reality.serverNames : []),
        ...(typeof tls.serverName === 'string' ? [tls.serverName] : []),
    ]
        .filter((name): name is string => typeof name === 'string')
        .map((name) => name.trim())
        .filter((name) => name && !name.includes('*'));
    return [...new Set(names)].slice(0, 20);
}

/** Основное подключение ноды: первое Reality, иначе первое на 443, иначе первое. */
export function primaryConnection(list: IBsConnection[]): IBsConnection | null {
    return (
        list.find((item) => item.security === 'reality') ??
        list.find((item) => item.port === 443) ??
        list[0] ??
        null
    );
}

// ── Наблюдение за мостами ───────────────────────────────────────────────────────────

export type TBsWatchState = 'backup' | 'down' | 'up';

export interface IBsWatchKey {
    announced: TBsWatchState;
    state: TBsWatchState;
    streak: number;
}

/**
 * Один обход наблюдения: новое состояние выходов и точек и о чём сообщить. Перемена — только если её видно два обхода
 * подряд (короткий сбой не шумит). Первый взгляд на аккаунт — без сообщений: иначе при подключении придёт всё, что
 * сломано давно. Новый выход или точка в уже знакомом аккаунте (правка, переключение ноды на резервный IP)
 * считается рабочим: не отвечает два обхода подряд — сообщим.
 */
export function bsWatchStep<T extends { state: TBsWatchState }>(
    before: Record<string, IBsWatchKey>,
    seen: Map<string, T>,
    firstLook: boolean,
): { changes: T[]; keys: Record<string, IBsWatchKey> } {
    const keys: Record<string, IBsWatchKey> = {};
    const changes: T[] = [];
    for (const [key, value] of seen) {
        const previous: IBsWatchKey | null =
            before[key] ?? (firstLook ? null : { state: 'up', streak: 0, announced: 'up' });
        if (!previous) {
            keys[key] = { state: value.state, streak: 1, announced: value.state };
            continue;
        }
        const streak = previous.state === value.state ? previous.streak + 1 : 1;
        let announced = previous.announced;
        if (streak >= 2 && announced !== value.state) {
            changes.push(value);
            announced = value.state;
        }
        keys[key] = { state: value.state, streak, announced };
    }
    return { changes, keys };
}
