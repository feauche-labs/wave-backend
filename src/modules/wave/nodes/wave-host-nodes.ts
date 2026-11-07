import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';

import type { PrismaService } from '@common/database/prisma.service';

import { hostNodes, IKeyHost } from '../integrations/wave-dpi.logic';

/**
 * Wave: на какие ноды ведёт каждый хост Ремны — одно правило для ключа DPI Checker (хост ноды в подписке) и для
 * сценариев (свои хосты ноды — те, что ведут только на неё): адрес хоста или IP его домена — адрес ноды; иначе
 * ноды, указанные у хоста; иначе единственная нода, на которой включено подключение хоста.
 */

const resolved = new Map<string, { at: number; ips: string[] }>();

/** IP домена хоста; кэш 10 минут, ошибка или 3 с без ответа — пусто. */
async function resolveHost(address: string): Promise<string[]> {
    const host = address.trim().toLowerCase();
    if (!host || isIP(host)) return [];
    const cached = resolved.get(host);
    if (cached && Date.now() - cached.at < 600_000) return cached.ips;
    const lookup = async (kind: 4 | 6) =>
        Promise.race([
            kind === 4 ? dnsPromises.resolve4(host) : dnsPromises.resolve6(host),
            new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 3_000)),
        ]).catch(() => [] as string[]);
    const ips = [...(await lookup(4)), ...(await lookup(6))];
    resolved.set(host, { at: Date.now(), ips });
    if (resolved.size > 500) resolved.clear();
    return ips;
}

/** Все хосты по порядку Ремны — с нодами, на которые они ведут. */
export async function hostsWithNodes(prisma: PrismaService): Promise<IKeyHost[]> {
    const [rows, nodes] = await Promise.all([
        prisma.hosts.findMany({
            select: {
                uuid: true,
                remark: true,
                address: true,
                port: true,
                isDisabled: true,
                nodes: { select: { nodeUuid: true } },
                configProfileInbounds: {
                    select: {
                        type: true,
                        configProfileInboundsToNodes: { select: { nodeUuid: true } },
                    },
                },
            },
            orderBy: { viewPosition: 'asc' },
        }),
        prisma.nodes.findMany({ select: { uuid: true, address: true } }),
    ]);
    const hosts: IKeyHost[] = [];
    for (const row of rows) {
        hosts.push({
            uuid: row.uuid,
            name: row.remark,
            address: row.address,
            port: row.port,
            disabled: row.isDisabled,
            protocol: (row.configProfileInbounds?.type ?? 'vless').toLowerCase(),
            nodeUuids: hostNodes({
                addresses: [row.address, ...(await resolveHost(row.address))],
                explicit: row.nodes.map((link) => link.nodeUuid),
                nodes,
                serving:
                    row.configProfileInbounds?.configProfileInboundsToNodes.map(
                        (link) => link.nodeUuid,
                    ) ?? [],
            }),
        });
    }
    return hosts;
}
