import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    NotFoundException,
    Param,
    ParseUUIDPipe,
    Post,
    Put,
    Query,
    UseFilters,
    UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { PrismaService } from '@common/database/prisma.service';
import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { RawCacheService } from '@common/raw-cache';
import { CACHE_KEYS, ROLE } from '@libs/contracts/constants';
import { TNodeSystemInfo, TNodeSystemStats } from '@libs/contracts/models/node-system.schema';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { WaveNodeFoldersService } from '../folders/wave-node-folders.service';
import { bsVerdict, IBsRow } from '../integrations/wave-bs.logic';
import { dpiVerdict, IDpiPoint } from '../integrations/wave-dpi.logic';
import { WaveScenarioRunsService } from '../scenarios/wave-scenario-runs.service';
import { WaveScenarioSettingsService } from '../scenarios/wave-scenario-settings.service';
import { triggerOf } from '../scenarios/wave-scenarios.types';
import { WaveIncidentNotifierService } from './wave-incident-notifier.service';
import { IWaveIncident, TWaveIncidentFilter, WaveIncidentsService } from './wave-incidents.service';
import { WaveMonitorSettingsService } from './wave-monitor-settings.service';
import { HYSTERESIS } from './wave-monitor.logic';
import { IWaveMonitorSettings } from './wave-monitor.settings';
import { HISTORY_KEEP_DAYS, WaveNodeMetricsService } from './wave-node-metrics.service';

const FILTERS: TWaveIncidentFilter[] = ['active', 'resolved', 'all'];
/** Проверки рядом с событием: начатые чуть раньше его открытия тоже о нём. */
const NEAR_MS = 30 * 60_000;
const PERIODS = ['1h', '24h', '7d'] as const;
const HISTORY_MAX_NODES = 50;

/** Wave: события по нодам, пороги мониторинга и замеры нод — для страницы «События» и карточки ноды. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave')
export class WaveIncidentsController {
    constructor(
        private readonly prisma: PrismaService,
        private readonly rawCache: RawCacheService,
        private readonly incidents: WaveIncidentsService,
        private readonly notifier: WaveIncidentNotifierService,
        private readonly settings: WaveMonitorSettingsService,
        private readonly metrics: WaveNodeMetricsService,
        private readonly folders: WaveNodeFoldersService,
        private readonly scenarioRuns: WaveScenarioRunsService,
        private readonly scenarioSettings: WaveScenarioSettingsService,
    ) {}

    @Get('incidents')
    @HttpCode(HttpStatus.OK)
    async list(
        @Query('filter') filter?: string,
        @Query('start') start?: string,
        @Query('size') size?: string,
        @Query('q') q?: string,
        @Query('node') node?: string,
    ) {
        const int = (value?: string) => (value && /^\d+$/.test(value) ? Number(value) : undefined);
        return {
            response: await this.incidents.list({
                filter: FILTERS.includes(filter as TWaveIncidentFilter)
                    ? (filter as TWaveIncidentFilter)
                    : 'all',
                start: int(start),
                size: int(size),
                q: q?.trim().slice(0, 100) || undefined,
                nodeUuid: node && /^[0-9a-f-]{36}$/i.test(node) ? node : undefined,
            }),
        };
    }

    @Get('incidents/summary')
    @HttpCode(HttpStatus.OK)
    async summary() {
        return { response: await this.incidents.summary() };
    }

    @Post('incidents/actions/delete-resolved')
    @HttpCode(HttpStatus.OK)
    async deleteResolved() {
        return { response: { deleted: await this.incidents.removeResolved() } };
    }

    @Get('incidents/:uuid')
    @HttpCode(HttpStatus.OK)
    async get(@Param('uuid', ParseUUIDPipe) uuid: string) {
        const incident = await this.incidents.get(uuid);
        if (!incident) throw new NotFoundException('Event not found');
        const [members, similar, node, wave, around] = await Promise.all([
            incident.kind === 'wave' ? this.incidents.members(uuid) : Promise.resolve([]),
            this.incidents.similar(incident),
            incident.nodeUuid ? this.nodeNow(incident.nodeUuid) : Promise.resolve(null),
            incident.waveUuid ? this.incidents.get(incident.waveUuid) : Promise.resolve(null),
            this.around(incident),
        ]);
        return { response: { incident, members, similar, node, wave, ...around } };
    }

    /** Закрыть вручную. Волна — вместе со всеми её нодами. Пока проблема не пройдёт, монитор не откроет снова. */
    @Post('incidents/:uuid/close')
    @HttpCode(HttpStatus.OK)
    async close(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        const incident = await this.incidents.get(uuid);
        if (!incident) throw new NotFoundException('Event not found');
        if (incident.status === 'resolved') return { response: incident };

        const settings = await this.settings.get();
        const by = `manual:${admin.username ?? 'admin'}`;
        const step = {
            at: new Date().toISOString(),
            step: 'closed_manual',
            tone: 'info' as const,
            by: admin.username ?? 'admin',
        };

        if (incident.kind === 'wave') {
            for (const member of await this.incidents.members(uuid)) {
                if (member.status !== 'open') continue;
                const closed = await this.incidents.resolve(member.uuid, by, step);
                if (closed) this.notifier.resolved(closed, settings);
            }
            await this.incidents.resolve(uuid, by, step);
            this.notifier.wave(uuid, settings);
        } else {
            const closed = await this.incidents.resolve(uuid, by, step);
            if (closed) {
                this.notifier.resolved(closed, settings);
                if (closed.waveUuid) await this.settleWave(closed.waveUuid, closed, settings);
            }
        }
        return { response: await this.incidents.get(uuid) };
    }

    @Delete('incidents/:uuid')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('uuid', ParseUUIDPipe) uuid: string) {
        if (!(await this.incidents.remove(uuid))) throw new NotFoundException('Event not found');
        return { response: { deleted: true } };
    }

    @Get('monitoring/settings')
    @HttpCode(HttpStatus.OK)
    async getSettings(): Promise<{ response: IWaveMonitorSettings }> {
        return { response: await this.settings.get() };
    }

    /** Пороги применяются сразу, без перезапуска панели. */
    @Put('monitoring/settings')
    @HttpCode(HttpStatus.OK)
    async saveSettings(@Body() body: unknown): Promise<{ response: IWaveMonitorSettings }> {
        if (!body || typeof body !== 'object') throw new BadRequestException('settings expected');
        return { response: await this.settings.save(body) };
    }

    @Get('nodes/folders')
    @HttpCode(HttpStatus.OK)
    async getFolders() {
        return { response: await this.folders.get() };
    }

    @Put('nodes/folders')
    @HttpCode(HttpStatus.OK)
    async saveFolders(@Body() body: unknown) {
        return { response: await this.folders.save(body) };
    }

    /** Окно ноды: свои пороги и обслуживание. */
    @Get('nodes/:uuid/monitoring')
    @HttpCode(HttpStatus.OK)
    async nodeMonitoring(@Param('uuid', ParseUUIDPipe) uuid: string) {
        await this.requireNode(uuid);
        return { response: await this.settings.nodeMonitoring(uuid) };
    }

    @Put('nodes/:uuid/monitoring')
    @HttpCode(HttpStatus.OK)
    async saveNodeMonitoring(@Param('uuid', ParseUUIDPipe) uuid: string, @Body() body: unknown) {
        await this.requireNode(uuid);
        return { response: await this.settings.saveOverrides(uuid, body) };
    }

    /** На обслуживании события по ноде не открываются, открытые закрываются; minutes: null — до отмены. */
    @Post('nodes/:uuid/maintenance')
    @HttpCode(HttpStatus.OK)
    async startMaintenance(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @Body() body: unknown,
        @GetJWTPayload() admin: IJWTAuthPayload,
    ) {
        await this.requireNode(uuid);
        const minutes = (body as { minutes?: unknown } | null)?.minutes ?? null;
        if (
            minutes !== null &&
            (typeof minutes !== 'number' ||
                !Number.isInteger(minutes) ||
                minutes < 5 ||
                minutes > 7 * 24 * 60)
        ) {
            throw new BadRequestException('minutes: 5–10080 or null');
        }
        return {
            response: await this.settings.startMaintenance(uuid, minutes, admin.username ?? null),
        };
    }

    @Delete('nodes/:uuid/maintenance')
    @HttpCode(HttpStatus.OK)
    async endMaintenance(@Param('uuid', ParseUUIDPipe) uuid: string) {
        await this.requireNode(uuid);
        return { response: await this.settings.endMaintenance(uuid) };
    }

    @Get('nodes/:uuid/metrics')
    @HttpCode(HttpStatus.OK)
    async nodeMetrics(
        @Param('uuid', ParseUUIDPipe) uuid: string,
        @Query('period') period?: string,
    ) {
        const value = PERIODS.includes(period as (typeof PERIODS)[number])
            ? (period as (typeof PERIODS)[number])
            : '24h';
        return { response: { period: value, points: await this.metrics.series(uuid, value) } };
    }

    /** История нескольких нод: ?nodes=uuid,uuid&from=ISO&to=ISO — не больше 50 нод и срока хранения замеров. */
    @Get('nodes/history')
    @HttpCode(HttpStatus.OK)
    async nodesHistory(
        @Query('nodes') nodes?: string,
        @Query('from') from?: string,
        @Query('to') to?: string,
    ) {
        const uuids = [...new Set((nodes ?? '').split(',').map((item) => item.trim()))].filter(
            (item) => /^[0-9a-f-]{36}$/i.test(item),
        );
        if (!uuids.length || uuids.length > HISTORY_MAX_NODES) {
            throw new BadRequestException(`Choose from 1 to ${HISTORY_MAX_NODES} nodes`);
        }
        const now = Date.now();
        const end = to ? new Date(to) : new Date(now);
        const start = from ? new Date(from) : new Date(end.getTime() - 86_400_000);
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) {
            throw new BadRequestException('The start of the period must be before its end');
        }
        // Старше срока хранения замеров нет — обрезаем начало, а не отказываем.
        const oldest = new Date(now - HISTORY_KEEP_DAYS * 86_400_000);
        return {
            response: await this.metrics.history(
                uuids,
                start < oldest ? oldest : start,
                end.getTime() > now ? new Date(now) : end,
            ),
        };
    }

    private async requireNode(uuid: string): Promise<void> {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: { uuid: true },
        });
        if (!node) throw new NotFoundException('Node not found');
    }

    /** Нода сейчас — для страницы события: на связи ли, онлайн, нагрузка, память, сколько работает. */
    private async nodeNow(uuid: string) {
        const node = await this.prisma.nodes.findUnique({
            where: { uuid },
            select: {
                uuid: true,
                name: true,
                address: true,
                port: true,
                countryCode: true,
                isConnected: true,
                isDisabled: true,
                lastStatusMessage: true,
                provider: { select: { name: true } },
            },
        });
        if (!node) return null;
        const [info, stats, online, uptime] = await this.rawCache.mget<unknown>([
            CACHE_KEYS.NODE_SYSTEM_INFO(uuid),
            CACHE_KEYS.NODE_SYSTEM_STATS(uuid),
            CACHE_KEYS.NODE_USERS_ONLINE(uuid),
            CACHE_KEYS.NODE_XRAY_UPTIME(uuid),
        ]);
        const sysInfo = info as null | TNodeSystemInfo;
        const sysStats = stats as null | TNodeSystemStats;
        const memTotal =
            sysInfo?.memoryTotal ?? (sysStats ? sysStats.memoryUsed + sysStats.memoryFree : null);
        return {
            uuid: node.uuid,
            name: node.name,
            address: node.port ? `${node.address}:${node.port}` : node.address,
            countryCode: node.countryCode,
            providerName: node.provider?.name ?? null,
            isConnected: node.isConnected,
            isDisabled: node.isDisabled,
            lastStatusMessage: node.lastStatusMessage,
            online: node.isConnected && online !== null ? Number(online) : null,
            load:
                node.isConnected && sysStats?.loadAvg?.length && sysInfo?.cpus
                    ? Math.round((sysStats.loadAvg[0] / sysInfo.cpus) * 100) / 100
                    : null,
            memPercent:
                node.isConnected && sysStats && memTotal
                    ? Math.round((sysStats.memoryUsed / memTotal) * 100)
                    : null,
            uptimeSec: node.isConnected && sysStats ? Math.round(sysStats.uptime) : null,
            xrayUptimeSec: node.isConnected && uptime !== null ? Number(uptime) : null,
        };
    }

    /**
     * Для блоков страницы события: проверки Check-Host (сейчас и та, по которой событие открылось), последние
     * проверки DPI и BS, что сделал сценарий, чего ждём до закрытия (онлайн, связь, нагрузка), отметка БС.
     */
    private async around(incident: IWaveIncident) {
        const nodeUuid = incident.nodeUuid;
        if (!nodeUuid || incident.kind === 'wave') return {};
        const d = incident.details;
        const from = new Date(incident.openedAt.getTime() - NEAR_MS);
        const to = incident.resolvedAt ?? new Date();
        const atOf = (brief: unknown) => {
            const at = (brief as { at?: unknown } | null | undefined)?.at;
            return typeof at === 'string' ? new Date(at) : null;
        };
        const openedAt = atOf(d.check) ?? atOf(d.outside);
        const trigger = triggerOf(incident.kind);
        const [row, settings, baselines, whitelist] = await Promise.all([
            this.prisma.nodes.findUnique({ where: { uuid: nodeUuid }, select: { address: true } }),
            this.settings.get(),
            this.metrics.baselines(),
            this.prisma.waveSetting.findUnique({ where: { key: 'nodes.whitelist' } }),
        ]);
        const [current, opened, history, dpi, bs, runs, rule] = await Promise.all([
            row
                ? this.prisma.waveNodeCheck.findFirst({
                      where: { nodeUuid, address: row.address, createdAt: { gte: from, lte: to } },
                      orderBy: { createdAt: 'desc' },
                  })
                : null,
            openedAt
                ? this.prisma.waveNodeCheck.findFirst({ where: { nodeUuid, createdAt: openedAt } })
                : null,
            this.prisma.waveNodeCheck.count({ where: { nodeUuid } }),
            this.prisma.waveDpiCheck.findFirst({
                where: { nodeUuid, createdAt: { gte: from, lte: to } },
                orderBy: { createdAt: 'desc' },
            }),
            this.prisma.waveBsRun.findFirst({
                where: { nodeUuid, status: { not: 'ready' }, createdAt: { gte: from, lte: to } },
                orderBy: { createdAt: 'desc' },
            }),
            this.scenarioRuns.forIncident(incident.uuid),
            trigger ? this.scenarioSettings.ruleOf(nodeUuid, trigger) : null,
        ]);
        const check = (value: typeof current) =>
            value
                ? {
                      uuid: value.uuid,
                      nodeUuid: value.nodeUuid,
                      address: value.address,
                      at: value.createdAt.toISOString(),
                      source: value.source,
                      verdict: value.verdict,
                      confirmed: value.confirmed,
                      error: value.error,
                      ports: value.ports,
                  }
                : null;
        const baseline = Number(d.baseline);
        const usual = baselines.get(nodeUuid) ?? null;
        const reach = incident.kind === 'node_blocked' || incident.kind === 'server_down';
        const points = (Array.isArray(dpi?.results) ? dpi.results : []) as unknown as IDpiPoint[];
        return {
            checks: {
                current: check(current),
                opened: opened && opened.uuid !== current?.uuid ? check(opened) : null,
                history,
            },
            dpi: dpi
                ? {
                      id: dpi.checkId,
                      status: dpi.status,
                      mode: dpi.mode,
                      source: dpi.source,
                      cost: dpi.cost,
                      createdAt: dpi.createdAt.toISOString(),
                      completedAt: dpi.completedAt?.toISOString() ?? null,
                      verdict: dpiVerdict(dpi),
                      points: points.map((point) => ({
                          location: point.location,
                          state: point.state,
                          reason: point.reason,
                      })),
                  }
                : null,
            bs: bs
                ? {
                      id: bs.id,
                      status: bs.status,
                      createdAt: bs.createdAt.toISOString(),
                      verdict: bsVerdict(
                          (Array.isArray(bs.rows) ? bs.rows : []) as unknown as IBsRow[],
                      ),
                  }
                : null,
            scenario: { rule, runs },
            whitelist:
                Array.isArray(whitelist?.value) &&
                (whitelist.value as unknown[]).includes(nodeUuid),
            need: {
                downChecks: settings.downRecoveryChecks,
                usual: usual === null ? null : Math.round(usual),
                // Порт снова открыт — ждём и онлайн: половина от меньшего из «до падения» и «обычно в этот час».
                online:
                    reach && Number.isFinite(baseline) && baseline > 0
                        ? Math.round(0.5 * Math.min(baseline, usual ?? baseline))
                        : incident.kind === 'online_drop' && Number.isFinite(baseline)
                          ? Math.round((baseline * settings.onlineRecoveryPercent) / 100)
                          : null,
                below: Number.isFinite(Number(d.threshold))
                    ? Math.round(Number(d.threshold) * HYSTERESIS * 100) / 100
                    : null,
                minutes: settings.resourceMinutes,
            },
        };
    }

    /** Закрыли вручную ноду из волны: если в волне больше никого, волна закончилась. */
    private async settleWave(
        waveUuid: string,
        closed: IWaveIncident,
        settings: IWaveMonitorSettings,
    ): Promise<void> {
        await this.incidents.appendStep(waveUuid, {
            at: new Date().toISOString(),
            step: 'wave_node_closed',
            tone: 'info',
            data: { node: closed.nodeName },
        });
        const members = await this.incidents.members(waveUuid);
        if (members.every((member) => member.status === 'resolved')) {
            await this.incidents.resolve(waveUuid, closed.resolvedBy ?? 'auto', {
                at: new Date().toISOString(),
                step: 'wave_end',
                tone: 'good',
            });
        }
        this.notifier.wave(waveUuid, settings);
    }
}
