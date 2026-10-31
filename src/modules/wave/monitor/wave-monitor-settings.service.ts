import { Prisma } from '@prisma/client';

import { Injectable } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import {
    IWaveMonitorSettings,
    normalizeMonitorSettings,
    WAVE_MONITOR_SETTINGS_KEY,
} from './wave-monitor.settings';
import { IWaveNodeOverrides } from './wave-monitor.types';

const NODE_OVERRIDES_KEY = 'monitoring.nodes';
const BACKUP_SETTINGS_KEY = 'backup.settings';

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
        const row = await this.prisma.waveSetting.findUnique({
            where: { key: NODE_OVERRIDES_KEY },
        });
        const value = (row?.value ?? {}) as Record<string, IWaveNodeOverrides>;
        return new Map(Object.entries(value && typeof value === 'object' ? value : {}));
    }
}
