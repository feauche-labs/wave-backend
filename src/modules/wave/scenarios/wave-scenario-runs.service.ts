import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveIncidentsService } from '../monitor/wave-incidents.service';
import { TWaveTimelineTone } from '../monitor/wave-monitor.types';
import { WaveScenarioHostsService } from './wave-scenario-hosts.service';
import {
    IWaveRunRule,
    IWaveRunStep,
    TWaveRunOutcome,
    TWaveRunRestore,
    TWaveRunStage,
    TWaveRunStatus,
    TWaveScenarioTrigger,
} from './wave-scenarios.types';

/**
 * Wave: попытки сценариев в базе (wave_scenario_runs) — журнал срабатываний для страницы «Сценарии», окна ноды и
 * страницы события. Шаги дописываются одной командой SQL (jsonb), без «прочитал-изменил-записал».
 */

type TRow = Prisma.WaveScenarioRunGetPayload<object>;

export interface IWaveRunView {
    createdAt: string;
    dueAt: string;
    finishedAt: null | string;
    /** Что держит попытка в хостах (только у открытой страницы события и окна ноды). */
    holds?: { after: string; field: 'disabled' | 'remark'; hostName: string; others: number }[];
    incidentUuid: string;
    kind: string;
    nodeName: string;
    nodeUuid: string;
    outcome: null | TWaveRunOutcome;
    restore: TWaveRunRestore;
    restoredAt: null | string;
    restoredBy: null | string;
    rule: IWaveRunRule;
    stage: TWaveRunStage;
    status: TWaveRunStatus;
    steps: IWaveRunStep[];
    trigger: TWaveScenarioTrigger;
    uuid: string;
}

const KEEP_DAYS = 90;

const TIMELINE_TONE: Record<IWaveRunStep['tone'], TWaveTimelineTone> = {
    ok: 'good',
    bad: 'bad',
    warn: 'warn',
    info: 'info',
    wait: 'info',
};

export const runView = (row: TRow): IWaveRunView => ({
    uuid: row.uuid,
    incidentUuid: row.incidentUuid,
    nodeUuid: row.nodeUuid,
    nodeName: row.nodeName,
    kind: row.kind,
    trigger: row.trigger as TWaveScenarioTrigger,
    rule: row.rule as unknown as IWaveRunRule,
    status: row.status as TWaveRunStatus,
    stage: row.stage as TWaveRunStage,
    outcome: (row.outcome ?? null) as null | TWaveRunOutcome,
    steps: (Array.isArray(row.steps) ? row.steps : []) as unknown as IWaveRunStep[],
    dueAt: row.dueAt.toISOString(),
    restore: row.restore as TWaveRunRestore,
    restoredAt: row.restoredAt?.toISOString() ?? null,
    restoredBy: row.restoredBy,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
});

@Injectable()
export class WaveScenarioRunsService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly hosts: WaveScenarioHostsService,
        private readonly incidents: WaveIncidentsService,
    ) {}

    /** Новая попытка; такая уже есть (событие и вид — одна попытка) — null. */
    public async create(data: {
        dueAt: Date;
        incidentUuid: string;
        kind: string;
        nodeName: string;
        nodeUuid: string;
        rule: IWaveRunRule;
        trigger: TWaveScenarioTrigger;
    }): Promise<null | TRow> {
        try {
            return await this.prisma.waveScenarioRun.create({
                data: {
                    ...data,
                    rule: data.rule as unknown as Prisma.InputJsonValue,
                    status: 'waiting',
                    stage: 'guard',
                },
            });
        } catch (error) {
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
                return null;
            throw error;
        }
    }

    public async get(uuid: string): Promise<null | TRow> {
        return this.prisma.waveScenarioRun.findUnique({ where: { uuid } });
    }

    public async appendStep(uuid: string, step: IWaveRunStep): Promise<void> {
        await this.prisma.$executeRaw`
            UPDATE wave_scenario_runs
            SET steps = steps || ${JSON.stringify([step])}::jsonb, updated_at = NOW()
            WHERE uuid = ${uuid}::uuid`;
    }

    /** Шаг — в попытку и строкой в «Что происходило» её события. */
    public async note(
        run: { incidentUuid: string; trigger: string; uuid: string },
        step: Omit<IWaveRunStep, 'at'>,
    ): Promise<IWaveRunStep> {
        const full: IWaveRunStep = { at: new Date().toISOString(), ...step };
        await this.appendStep(run.uuid, full);
        await this.incidents
            .appendStep(run.incidentUuid, {
                at: full.at,
                step: 'scenario',
                tone: TIMELINE_TONE[full.tone],
                data: { s: full.step, code: full.code, trigger: run.trigger, ...full.data },
            })
            .catch(() => undefined);
        return full;
    }

    public async update(uuid: string, data: Prisma.WaveScenarioRunUpdateInput): Promise<void> {
        await this.prisma.waveScenarioRun.update({ where: { uuid }, data });
    }

    /** Когда на этой ноде по той же строке в последний раз вернули как было — для паузы между сбоями. */
    public async lastRestored(
        nodeUuid: string,
        trigger: TWaveScenarioTrigger,
    ): Promise<Date | null> {
        const row = await this.prisma.waveScenarioRun.findFirst({
            where: { nodeUuid, trigger, restoredAt: { not: null } },
            orderBy: { restoredAt: 'desc' },
            select: { restoredAt: true },
        });
        return row?.restoredAt ?? null;
    }

    /** Журнал: новые сверху; отменённые (событие кончилось раньше срока) не показываем — это не срабатывание. */
    public async list(query: {
        node?: string;
        size?: number;
        start?: number;
    }): Promise<{ items: IWaveRunView[]; total: number }> {
        const where: Prisma.WaveScenarioRunWhereInput = {
            status: { not: 'cancelled' },
            ...(query.node ? { nodeUuid: query.node } : {}),
        };
        const [rows, total] = await Promise.all([
            this.prisma.waveScenarioRun.findMany({
                where,
                orderBy: { createdAt: 'desc' },
                skip: Math.max(query.start ?? 0, 0),
                take: Math.min(Math.max(query.size ?? 20, 1), 100),
            }),
            this.prisma.waveScenarioRun.count({ where }),
        ]);
        return { items: rows.map(runView), total };
    }

    /** Попытки события — для блока «Что сделал сценарий», с тем, что каждая держит в хостах. */
    public async forIncident(incidentUuid: string): Promise<IWaveRunView[]> {
        const rows = await this.prisma.waveScenarioRun.findMany({
            where: { incidentUuid },
            orderBy: { createdAt: 'asc' },
        });
        return Promise.all(
            rows.map(async (row) => ({
                ...runView(row),
                holds: row.restore === 'none' ? [] : await this.hosts.holdsOf(row.uuid),
            })),
        );
    }

    public async cleanup(): Promise<void> {
        await this.prisma.waveScenarioRun.deleteMany({
            where: {
                createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) },
                // Держит хосты (или возврат выключен) — попытка нужна, пока хосты не вернут.
                restore: { notIn: ['held', 'kept'] },
                status: { in: ['done', 'cancelled'] },
            },
        });
    }
}
