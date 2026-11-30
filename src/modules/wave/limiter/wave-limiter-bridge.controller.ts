import { Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

import {
    BadRequestException,
    Body,
    CanActivate,
    Controller,
    ExecutionContext,
    Get,
    HttpCode,
    Injectable,
    NotFoundException,
    Param,
    Post,
    Query,
    UnauthorizedException,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { PrismaService } from '@common/database/prisma.service';
import { isLimiterLoopback } from '@common/middlewares/proxy-check.middleware';

import { UsersService } from '@modules/users/users.service';

import { NodesQueuesService } from '@queue/_nodes';

import { WaveLimiterSecretsService } from './wave-limiter-control.service';
import { limiterSubscriptionUrl } from './wave-limiter.settings';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function equalSecrets(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}

/** Пускает только движок Limiter: секрет живёт в памяти процесса и передаётся движку при запуске. */
@Injectable()
export class WaveLimiterBridgeGuard implements CanActivate {
    constructor(private readonly secrets: WaveLimiterSecretsService) {}

    public canActivate(context: ExecutionContext): boolean {
        const request = context.switchToHttp().getRequest<Request>();
        const header = request.headers.authorization ?? '';
        if (
            !isLimiterLoopback(request) ||
            !header.startsWith('Bearer ') ||
            !equalSecrets(header.slice(7), this.secrets.apiToken)
        )
            throw new UnauthorizedException('Invalid Limiter bridge credential');
        return true;
    }
}

function userId(value: string): bigint {
    if (!/^[1-9][0-9]{0,15}$/.test(value)) throw new BadRequestException('Invalid numeric user ID');
    const id = BigInt(value);
    if (id > BigInt(Number.MAX_SAFE_INTEGER)) throw new BadRequestException('Numeric ID too large');
    return id;
}

function userIds(values: unknown): bigint[] {
    if (
        !Array.isArray(values) ||
        values.length > 1000 ||
        values.some((v) => typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1)
    )
        throw new BadRequestException('Invalid user IDs');
    return values.map((v: number) => BigInt(v));
}

interface IHwidRow {
    createdAt: Date;
    deviceModel: null | string;
    hwid: string;
    osVersion: null | string;
    platform: null | string;
    requestIp: null | string;
    updatedAt: Date;
    userAgent: null | string;
    userId: bigint;
}

const hwidView = (d: IHwidRow) => ({
    hwid: d.hwid,
    userId: Number(d.userId),
    platform: d.platform ?? '',
    osVersion: d.osVersion ?? '',
    deviceModel: d.deviceModel ?? '',
    userAgent: d.userAgent ?? '',
    requestIp: d.requestIp ?? '',
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
});

/**
 * Wave: «мост» для движка Limiter. Движок написан под API Remnawave (те же адреса и ответы: /api/nodes,
 * /api/connections/..., /api/users/:id и т. д.), но ключ API ему не выдаём: он ходит сюда с секретом процесса,
 * а здесь те же данные берутся напрямую из базы и очередей. Только чтение, кроме включения/отключения
 * пользователя и сброса подключений — ровно то, что движок умеет.
 */
@ApiExcludeController()
@Controller('wave/limiter/bridge/api')
@UseGuards(WaveLimiterBridgeGuard)
export class WaveLimiterBridgeController {
    constructor(
        private readonly prisma: PrismaService,
        private readonly queues: NodesQueuesService,
        private readonly users: UsersService,
    ) {}

    @Get('nodes')
    public async nodes() {
        const rows = await this.prisma.nodes.findMany({
            select: {
                uuid: true,
                name: true,
                address: true,
                isConnected: true,
                isDisabled: true,
                countryCode: true,
            },
        });
        return { response: rows };
    }

    @Post('connections/by-node/:nodeUuid')
    @HttpCode(200)
    public async requestIps(@Param('nodeUuid') nodeUuid: string) {
        if (!UUID.test(nodeUuid)) throw new BadRequestException('Invalid node ID');
        const scheduled = await this.queues.connectionsByNode({ nodeUuid });
        if (!scheduled?.jobId) throw new BadRequestException('Unable to schedule node IP request');
        return { response: { jobId: scheduled.jobId } };
    }

    @Get('connections/by-node/:jobId')
    public async ipsResult(@Param('jobId') jobId: string) {
        if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(jobId)) throw new BadRequestException('Invalid job ID');
        const data = await this.queues.connectionsByNodeResult(jobId);
        if (!data) throw new NotFoundException('Node IP request not found');
        return {
            response: {
                isCompleted: data.isCompleted,
                isFailed: data.isFailed,
                result: data.result
                    ? {
                          ...data.result,
                          users: data.result.users.map((u) => ({ ...u, userId: Number(u.userId) })),
                      }
                    : null,
            },
        };
    }

    @Get('users/:userId')
    public async user(@Param('userId') param: string) {
        const user = await this.prisma.users.findUnique({
            where: { id: userId(param) },
            select: {
                id: true,
                username: true,
                status: true,
                email: true,
                telegramId: true,
                shortUuid: true,
                hwidDeviceLimit: true,
                createdAt: true,
                activeInternalSquads: {
                    select: { internalSquad: { select: { uuid: true, name: true } } },
                },
            },
        });
        if (!user) throw new NotFoundException('User does not exist');
        return {
            response: {
                id: Number(user.id),
                username: user.username,
                status: user.status,
                email: user.email,
                telegramId: user.telegramId === null ? null : Number(user.telegramId),
                hwidDeviceLimit: user.hwidDeviceLimit,
                subscriptionUrl: limiterSubscriptionUrl(user.shortUuid) ?? '',
                createdAt: user.createdAt,
                activeInternalSquads: user.activeInternalSquads.map((x) => x.internalSquad),
            },
        };
    }

    /** Ошибки A029/A030 («уже отключён/включён») движок распознаёт в ответе 400 — передаём их как есть. */
    @Post('users/:userId/actions/disable')
    @HttpCode(200)
    public async disable(@Param('userId') param: string) {
        const result = await this.users.disableUser(Number(userId(param)));
        if (!result.isOk)
            throw new BadRequestException({
                statusCode: 400,
                code: result.code,
                message: result.message ?? 'Unable to disable user',
            });
        return { response: { success: true } };
    }

    @Post('users/:userId/actions/enable')
    @HttpCode(200)
    public async enable(@Param('userId') param: string) {
        const result = await this.users.enableUser(Number(userId(param)));
        if (!result.isOk)
            throw new BadRequestException({
                statusCode: 400,
                code: result.code,
                message: result.message ?? 'Unable to enable user',
            });
        return { response: { success: true } };
    }

    @Post('connections/drop')
    @HttpCode(200)
    public async drop(
        @Body() body: {
            dropBy?: { by?: string; userIds?: number[] };
            targetNodes?: { target?: string };
        },
    ) {
        if (body?.dropBy?.by !== 'userIds' || body?.targetNodes?.target !== 'allNodes')
            throw new BadRequestException('Only userIds/allNodes are supported');
        const ids = userIds(body.dropBy.userIds);
        const nodes = await this.prisma.nodes.findMany({
            where: { isConnected: true, isDisabled: false },
            select: { address: true, port: true, proxyUrl: true },
        });
        for (const node of nodes) {
            await this.queues.dropUsersConnections({
                data: { userIds: ids.map(String) },
                node: { address: node.address, port: node.port, proxyUrl: node.proxyUrl },
            });
        }
        return { response: { eventSent: true } };
    }

    @Get('hwid/devices/:userId')
    public async userDevices(@Param('userId') param: string) {
        const rows = await this.prisma.hwidUserDevices.findMany({
            where: { userId: userId(param) },
            orderBy: { createdAt: 'desc' },
            take: 500,
        });
        return { response: { total: rows.length, devices: rows.map(hwidView) } };
    }

    @Get('hwid/devices')
    public async devices(
        @Query('start') from?: string,
        @Query('size') size?: string,
        @Query('filters') filters?: string,
    ) {
        const start = Number(from ?? 0);
        const count = Number(size ?? 100);
        if (
            !Number.isSafeInteger(start) ||
            start < 0 ||
            !Number.isSafeInteger(count) ||
            count < 1 ||
            count > 1000
        )
            throw new BadRequestException('Invalid pagination');
        let hwid: string | undefined;
        if (filters) {
            try {
                const parsed = JSON.parse(filters) as { id: string; value: string }[];
                if (
                    !Array.isArray(parsed) ||
                    parsed.length > 2 ||
                    parsed.some((x) => x.id !== 'hwid' || typeof x.value !== 'string')
                )
                    throw new Error('invalid filter');
                hwid = parsed[0]?.value;
            } catch {
                throw new BadRequestException('Invalid HWID filter');
            }
        }
        const where = hwid === undefined ? {} : { hwid };
        const [total, rows] = await Promise.all([
            this.prisma.hwidUserDevices.count({ where }),
            this.prisma.hwidUserDevices.findMany({
                where,
                orderBy: [{ createdAt: 'desc' }, { userId: 'asc' }, { hwid: 'asc' }],
                skip: start,
                take: count,
            }),
        ]);
        return { response: { total, devices: rows.map(hwidView) } };
    }

    @Get('users/:userId/subscription-request-history')
    public async requestHistory(@Param('userId') param: string) {
        const rows = await this.prisma.userSubscriptionRequestHistory.findMany({
            where: { userId: userId(param) },
            orderBy: { requestAt: 'desc' },
            take: 200,
            select: { requestAt: true, requestIp: true, userAgent: true },
        });
        return {
            response: {
                total: rows.length,
                records: rows.map((r) => ({
                    requestAt: r.requestAt,
                    requestIp: r.requestIp ?? '',
                    userAgent: r.userAgent ?? '',
                })),
            },
        };
    }

    @Post('bandwidth-stats/nodes/usage')
    @HttpCode(200)
    public async bandwidth(
        @Query('start') start: string,
        @Query('end') end: string,
        @Query('minTotalBytes') threshold: string | undefined,
        @Body() body: { nodesUuids?: string[] },
    ) {
        if (
            !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
            start !== end ||
            !Array.isArray(body?.nodesUuids) ||
            body.nodesUuids.length > 300 ||
            body.nodesUuids.some((x) => typeof x !== 'string' || !UUID.test(x))
        )
            throw new BadRequestException('Invalid node usage query');
        const minRaw = threshold ?? '0';
        if (!/^\d{1,15}$/.test(minRaw)) throw new BadRequestException('Invalid minimum traffic');
        const nodeUuids = body.nodesUuids;
        if (nodeUuids.length === 0) return { response: { nodes: [] } };
        const nodes = await this.prisma.nodes.findMany({
            where: { uuid: { in: nodeUuids } },
            select: { id: true, uuid: true },
        });
        const uuidById = new Map(nodes.map((n) => [n.id.toString(), n.uuid]));
        const rows = nodes.length
            ? await this.prisma.nodesUserUsageHistory.findMany({
                  where: {
                      nodeId: { in: nodes.map((n) => n.id) },
                      createdAt: new Date(`${start}T00:00:00.000Z`),
                      totalBytes: { gte: BigInt(minRaw) },
                  },
                  select: { nodeId: true, userId: true, totalBytes: true },
              })
            : [];
        return {
            response: {
                nodes: nodeUuids.map((uuid) => ({
                    uuid,
                    users: rows
                        .filter((r) => uuidById.get(r.nodeId.toString()) === uuid)
                        .map((r) => ({ id: Number(r.userId), totalBytes: Number(r.totalBytes) })),
                })),
            },
        };
    }
}
