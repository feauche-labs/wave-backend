import { Prisma } from '@prisma/client';

import { BadRequestException, Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import {
    IWaveMonitorSettings,
    normalizeMonitorSettings,
    WAVE_MONITOR_SETTINGS_KEY,
} from './wave-monitor.settings';
import { IWaveNodeMaintenance, IWaveNodeOverrides, maintenanceActive } from './wave-monitor.types';

const NODE_OVERRIDES_KEY = 'monitoring.nodes';
const MAINTENANCE_KEY = 'monitoring.maintenance';
const BACKUP_SETTINGS_KEY = 'backup.settings';

/** Свои пороги ноды: допустимые значения. Пусто или null — порог общий. */
const OVERRIDE_LIMITS: Record<keyof IWaveNodeOverrides, [number, number]> = {
    cpuLoadPerCore: [0.1, 20],
    memPercent: [10, 100],
    channelMbps: [1, 1_000_000],
};

export interface IWaveNodeMonitoring {
    maintenance: IWaveNodeMaintenance | null;
    overrides: IWaveNodeOverrides;
}

/** Wave: пороги мониторинга и свои пороги нод — в wave_settings, читаются на лету. */
@Injectable()
export class WaveMonitorSettingsService {
    constructor(private readonly prisma: PrismaService) {}

    public async get(): Promise<IWaveMonitorSettings> {
        const rows = await this.prisma.waveSetting.findMany({
            where: { key: { in: [WAVE_MONITOR_SETTINGS_KEY, BACKUP_SETTINGS_KEY] } },
        });
        const own = rows.find((row) => row.key === WAVE_MONITOR_SETTINGS_KEY)?.value as
            | Record<string, unknown>
            | undefined;
        // Пояс ещё не выбран — берём тот, что браузер владельца отдал настройкам копий.
        const backupZone = (
            rows.find((row) => row.key === BACKUP_SETTINGS_KEY)?.value as
                | { timezone?: unknown }
                | undefined
        )?.timezone;
        return normalizeMonitorSettings({
            ...(own?.timeZone ? {} : { timeZone: backupZone }),
            ...own,
        });
    }

    public async save(input: unknown): Promise<IWaveMonitorSettings> {
        const current = await this.get();
        const value = normalizeMonitorSettings({
            ...current,
            ...(input && typeof input === 'object' ? input : {}),
        });
        await this.prisma.waveSetting.upsert({
            where: { key: WAVE_MONITOR_SETTINGS_KEY },
            create: {
                key: WAVE_MONITOR_SETTINGS_KEY,
                value: value as unknown as Prisma.InputJsonValue,
            },
            update: { value: value as unknown as Prisma.InputJsonValue },
        });
        return value;
    }

    public async overrides(): Promise<Map<string, IWaveNodeOverrides>> {
        return new Map(Object.entries(await this.readMap<IWaveNodeOverrides>(NODE_OVERRIDES_KEY)));
    }

    /** Ноды на обслуживании (вместе с истёкшими — их отсеивает maintenanceActive). */
    public async maintenance(): Promise<Map<string, IWaveNodeMaintenance>> {
        return new Map(Object.entries(await this.readMap<IWaveNodeMaintenance>(MAINTENANCE_KEY)));
    }

    /** Окно ноды: свои пороги и обслуживание, если оно идёт сейчас. */
    public async nodeMonitoring(uuid: string): Promise<IWaveNodeMonitoring> {
        const [overrides, maintenance] = await Promise.all([this.overrides(), this.maintenance()]);
        const entry = maintenance.get(uuid);
        return {
            overrides: overrides.get(uuid) ?? {},
            maintenance: maintenanceActive(entry, Date.now()) ? (entry ?? null) : null,
        };
    }

    /** Свои пороги ноды. Поле null или пустое — снова общий порог. */
    public async saveOverrides(uuid: string, input: unknown): Promise<IWaveNodeMonitoring> {
        const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
        const map = await this.readMap<IWaveNodeOverrides>(NODE_OVERRIDES_KEY);
        const next: IWaveNodeOverrides = { ...map[uuid] };
        for (const key of Object.keys(OVERRIDE_LIMITS) as (keyof IWaveNodeOverrides)[]) {
            if (!(key in body)) continue;
            const value = body[key];
            if (value === null || value === undefined || value === '') {
                delete next[key];
                continue;
            }
            const [min, max] = OVERRIDE_LIMITS[key];
            if (
                typeof value !== 'number' ||
                !Number.isFinite(value) ||
                value < min ||
                value > max
            ) {
                throw new BadRequestException(`${key}: ${min}–${max}`);
            }
            next[key] = Math.round(value * 100) / 100;
        }
        if (Object.keys(next).length) map[uuid] = next;
        else delete map[uuid];
        await this.writeMap(NODE_OVERRIDES_KEY, map);
        return this.nodeMonitoring(uuid);
    }

    /** Поставить на обслуживание: на minutes минут или до отмены (null). */
    public async startMaintenance(
        uuid: string,
        minutes: null | number,
        by: null | string,
    ): Promise<IWaveNodeMonitoring> {
        const map = this.withoutExpired(await this.readMap<IWaveNodeMaintenance>(MAINTENANCE_KEY));
        const now = Date.now();
        map[uuid] = {
            since: map[uuid]?.since ?? new Date(now).toISOString(),
            until: minutes === null ? null : new Date(now + minutes * 60_000).toISOString(),
            by,
        };
        await this.writeMap(MAINTENANCE_KEY, map);
        return this.nodeMonitoring(uuid);
    }

    public async endMaintenance(uuid: string): Promise<IWaveNodeMonitoring> {
        const map = this.withoutExpired(await this.readMap<IWaveNodeMaintenance>(MAINTENANCE_KEY));
        delete map[uuid];
        await this.writeMap(MAINTENANCE_KEY, map);
        return this.nodeMonitoring(uuid);
    }

    private withoutExpired(map: Record<string, IWaveNodeMaintenance>) {
        const now = Date.now();
        return Object.fromEntries(
            Object.entries(map).filter(([, entry]) => maintenanceActive(entry, now)),
        );
    }

    private async readMap<T>(key: string): Promise<Record<string, T>> {
        const row = await this.prisma.waveSetting.findUnique({ where: { key } });
        const value = row?.value;
        return value && typeof value === 'object' && !Array.isArray(value)
            ? { ...(value as Record<string, T>) }
            : {};
    }

    private async writeMap(key: string, value: Record<string, unknown>): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value: value as Prisma.InputJsonValue },
            update: { value: value as Prisma.InputJsonValue },
        });
    }
}
