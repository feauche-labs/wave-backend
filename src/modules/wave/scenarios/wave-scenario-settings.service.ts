import { Prisma } from '@prisma/client';

import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { ruleFor } from './wave-scenarios.logic';
import {
    emptyRules,
    IWaveRunRule,
    IWaveScenarioNodeRules,
    IWaveScenarioSettings,
    normalizeNodeRules,
    normalizeSettings,
    TWaveScenarioTrigger,
    WAVE_SCENARIO_DEFAULTS,
    WAVE_SCENARIO_NODE_PREFIX,
    WAVE_SCENARIO_SETTINGS_KEY,
} from './wave-scenarios.types';

/** Прежнее «Переключать само» у ноды — в её записи резервных IP. */
const RESERVE_PREFIX = 'nodes.reserve:';

const json = (value: unknown) => value as Prisma.InputJsonValue;

/**
 * Wave: настройки сценариев — общая таблица и свои правила нод (своя запись на ноду: правки двух нод одновременно не
 * затирают друг друга). Читаются на каждом шаге планировщика.
 *
 * Первое чтение после обновления переносит включённое у нод «Переключать само» в их свои правила: строка
 * «Похоже на блокировку» — сразу, только резервный IP (как работало раньше), а флаг в записи резервных IP снимается.
 */
@Injectable()
export class WaveScenarioSettingsService {
    private readonly logger = new Logger(WaveScenarioSettingsService.name);

    constructor(private readonly prisma: PrismaService) {}

    public async get(): Promise<IWaveScenarioSettings> {
        const row = await this.prisma.waveSetting.findUnique({
            where: { key: WAVE_SCENARIO_SETTINGS_KEY },
        });
        if (row) return normalizeSettings(row.value);
        return this.migrate();
    }

    public async save(input: unknown): Promise<IWaveScenarioSettings> {
        const current = await this.get();
        const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
        // Что не прислали — остаётся как было (и строка таблицы, и настройка шага).
        const part = (key: 'dpi' | 'name' | 'reserve' | 'rows') => ({
            ...current[key],
            ...(body[key] && typeof body[key] === 'object' ? (body[key] as object) : {}),
        });
        const value = normalizeSettings({
            ...current,
            ...body,
            rows: part('rows'),
            dpi: part('dpi'),
            reserve: part('reserve'),
            name: part('name'),
        });
        await this.write(WAVE_SCENARIO_SETTINGS_KEY, value);
        return value;
    }

    /** Свои правила всех нод, у которых они есть. */
    public async nodeRules(
        settings?: IWaveScenarioSettings,
    ): Promise<Map<string, IWaveScenarioNodeRules>> {
        const base = settings ?? (await this.get());
        const rows = await this.prisma.waveSetting.findMany({
            where: { key: { startsWith: WAVE_SCENARIO_NODE_PREFIX } },
        });
        const result = new Map<string, IWaveScenarioNodeRules>();
        for (const row of rows) {
            const rules = normalizeNodeRules(row.value, base);
            if (!emptyRules(rules))
                result.set(row.key.slice(WAVE_SCENARIO_NODE_PREFIX.length), rules);
        }
        return result;
    }

    public async nodeRule(uuid: string): Promise<IWaveScenarioNodeRules | null> {
        const base = await this.get();
        const row = await this.prisma.waveSetting.findUnique({
            where: { key: `${WAVE_SCENARIO_NODE_PREFIX}${uuid}` },
        });
        if (!row) return null;
        const rules = normalizeNodeRules(row.value, base);
        return emptyRules(rules) ? null : rules;
    }

    /** Своё целиком: строки, которых нет, — «как у всех»; пусто — запись ноды убирается. */
    public async saveNodeRules(
        uuid: string,
        input: unknown,
    ): Promise<IWaveScenarioNodeRules | null> {
        const base = await this.get();
        const rules = normalizeNodeRules(input, base);
        const key = `${WAVE_SCENARIO_NODE_PREFIX}${uuid}`;
        if (emptyRules(rules)) {
            await this.prisma.waveSetting.deleteMany({ where: { key } });
            return null;
        }
        await this.write(key, rules);
        return rules;
    }

    public async removeNodeRules(uuid: string): Promise<void> {
        await this.prisma.waveSetting.deleteMany({
            where: { key: `${WAVE_SCENARIO_NODE_PREFIX}${uuid}` },
        });
    }

    /** Что сработает у ноды по строке — своё или общее. */
    public async ruleOf(uuid: string, trigger: TWaveScenarioTrigger): Promise<IWaveRunRule> {
        const settings = await this.get();
        return ruleFor(settings, (await this.nodeRule(uuid)) ?? undefined, trigger);
    }

    /** Нода сама перейдёт на резервный IP при блокировке — строка «Похоже на блокировку» с резервным IP. */
    public async reserveAuto(uuid: string): Promise<{ on: boolean; own: boolean }> {
        const rule = await this.ruleOf(uuid, 'node_blocked');
        return { on: rule.steps.reserve, own: rule.own };
    }

    // ── Внутреннее ──────────────────────────────────────────────────────────────────

    /** Первый запуск: общая таблица по умолчанию и перенос «Переключать само» в свои правила нод. */
    private async migrate(): Promise<IWaveScenarioSettings> {
        const settings = normalizeSettings(WAVE_SCENARIO_DEFAULTS);
        try {
            const reserves = await this.prisma.waveSetting.findMany({
                where: { key: { startsWith: RESERVE_PREFIX } },
            });
            for (const row of reserves) {
                const value = (row.value ?? {}) as Record<string, unknown>;
                if (value.auto !== true) continue;
                const uuid = row.key.slice(RESERVE_PREFIX.length);
                const key = `${WAVE_SCENARIO_NODE_PREFIX}${uuid}`;
                const existing = await this.prisma.waveSetting.findUnique({ where: { key } });
                const rules = normalizeNodeRules(existing?.value, settings);
                rules.rows.node_blocked = {
                    hold: 0,
                    guard: false,
                    steps: { dpi: false, reserve: true, disable: false, rename: false },
                };
                await this.write(key, rules);
                await this.write(row.key, { ...value, auto: false });
            }
        } catch (error) {
            this.logger.warn(`Scenario settings migration: ${String(error)}`);
        }
        await this.prisma.waveSetting.upsert({
            where: { key: WAVE_SCENARIO_SETTINGS_KEY },
            create: { key: WAVE_SCENARIO_SETTINGS_KEY, value: json(settings) },
            // Второй процесс успел первым — его запись не трогаем.
            update: {},
        });
        const saved = await this.prisma.waveSetting.findUnique({
            where: { key: WAVE_SCENARIO_SETTINGS_KEY },
        });
        return normalizeSettings(saved?.value ?? settings);
    }

    private async write(key: string, value: unknown): Promise<void> {
        await this.prisma.waveSetting.upsert({
            where: { key },
            create: { key, value: json(value) },
            update: { value: json(value) },
        });
    }
}
