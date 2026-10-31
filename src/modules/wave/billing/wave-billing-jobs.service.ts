import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { WaveMonitorSettingsService } from '../monitor/wave-monitor-settings.service';
import { WaveBillingRatesService } from './wave-billing-rates.service';
import { WaveBillingTelegramService } from './wave-billing-telegram.service';
import {
    dueStateOf,
    toRubMinor,
    TWaveBillingCurrency,
    TWaveBillingKind,
    TWaveBillingPeriodUnit,
} from './wave-billing.logic';
import { billingMessage } from './wave-billing.messages';
import { WaveBillingService } from './wave-billing.service';

const TICK_MS = 60_000;
const FIRST_TICK_MS = 15_000;
const DAY_MS = 86_400_000;
/** Оплаты, от которых зависит, работает ли нода: хостинг и аренда. Домен и сертификат ноду не выключают. */
const NODE_PAYMENT_KINDS: readonly string[] = ['server', 'rent'];

/**
 * Wave: фоновая часть биллинга — только в процессе планировщика (он один). Раз в минуту: автоплатежи,
 * напоминания в Telegram («скоро» — один раз на срок, без звука; «просрочено» — в срок и раз в сутки),
 * досчёт рублей у оплат без курса и сегодняшний курс ЦБ.
 */
@Injectable()
export class WaveBillingJobsService implements OnApplicationBootstrap, OnModuleDestroy {
    private readonly logger = new Logger(WaveBillingJobsService.name);
    private readonly timers: NodeJS.Timeout[] = [];
    private running = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly billing: WaveBillingService,
        private readonly rates: WaveBillingRatesService,
        private readonly telegram: WaveBillingTelegramService,
        private readonly monitorSettings: WaveMonitorSettingsService,
    ) {}

    public onApplicationBootstrap(): void {
        const first = setTimeout(() => void this.tick(), FIRST_TICK_MS);
        first.unref();
        const timer = setInterval(() => void this.tick(), TICK_MS);
        timer.unref();
        this.timers.push(first, timer);
    }

    public onModuleDestroy(): void {
        for (const timer of this.timers) clearTimeout(timer);
    }

    public async tick(): Promise<void> {
        if (this.running) return;
        this.running = true;
        // Шаги независимы: сбой автоплатежа или курса не должен отменять напоминания.
        const step = async (name: string, task: () => Promise<unknown>) => {
            try {
                await task();
            } catch (error) {
                this.logger.warn(
                    `Billing (${name}): ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        };
        try {
            await step('auto-charge', () => this.billing.runAutoCharge());
            await step('reminders', () => this.reminders());
            await step('missing rates', () => this.billing.fillMissingRates());
            // Курс на сегодня панель получает сама — страница «Биллинга» не ждёт ЦБ.
            await step('today rate', () => this.rates.ratesOn(new Date()));
        } finally {
            this.running = false;
        }
    }

    /** Напоминания: «скоро» — один раз на срок; «просрочено» — в срок и раз в сутки, пока не продлят. */
    public async reminders(now = new Date()): Promise<number> {
        const rows = await this.billing.reminderCandidates(now);
        if (rows.length === 0) return 0;
        const [settings, providers, timeZone] = await Promise.all([
            this.monitorSettings.get(),
            this.billing.providerMap(),
            this.billing.timeZone(),
        ]);
        let sent = 0;
        for (const row of rows) {
            const state = dueStateOf(row, now);
            let kind: 'overdue' | 'soon' | null = null;
            if (state === 'overdue') {
                const last = row.notifiedState === 'overdue' ? row.notifiedAt : null;
                if (!last || now.getTime() - last.getTime() >= DAY_MS) kind = 'overdue';
            } else if ((state === 'soon' || state === 'today') && row.notifiedState === null) {
                kind = 'soon';
            }
            if (!kind) continue;

            const event = kind === 'overdue' ? 'wave.billing_overdue' : 'wave.billing_soon';
            // Сообщения этого вида выключены или Telegram не настроен — не отмечаем: включат — напоминание придёт.
            if (!this.telegram.isOn(event)) continue;
            const refs = this.billing.refs(row);
            const down =
                kind === 'overdue' && NODE_PAYMENT_KINDS.includes(row.kind) && refs.length
                    ? await this.downNodes(refs.map((ref) => ref.uuid))
                    : new Set<string>();
            const currency = row.currency as TWaveBillingCurrency;
            const rate = await this.rates.rate(currency, now);
            const text = billingMessage({
                state: kind,
                kind: row.kind as TWaveBillingKind,
                title: row.title,
                provider: row.providerUuid ? (providers.get(row.providerUuid)?.name ?? null) : null,
                domain: row.domain,
                amountMinor: Number(row.amountMinor),
                currency,
                amountRubMinor: rate === null ? null : toRubMinor(Number(row.amountMinor), rate),
                periodUnit: row.periodUnit as TWaveBillingPeriodUnit,
                periodCount: row.periodCount,
                paidUntil: row.paidUntil,
                nodes: refs.map((ref) => ({ name: ref.name, down: down.has(ref.uuid) })),
                note: row.note,
                now,
                timeZone,
            });
            try {
                await this.telegram.send(text, {
                    silent: kind === 'soon' ? settings.warnSilent : false,
                });
            } catch (error) {
                // Не отмечаем — повторим через минуту.
                this.logger.warn(
                    `Billing reminder "${row.title}": ${error instanceof Error ? error.message : String(error)}`,
                );
                continue;
            }
            await this.billing.markNotified(row.id, kind, now);
            sent += 1;
            this.logger.log(
                `Billing: ${kind === 'overdue' ? 'overdue' : 'due soon'} — "${row.title}", due ${row.paidUntil.toISOString()}`,
            );
        }
        return sent;
    }

    /** Ноды оплаты, по которым сейчас открыто событие «нода не на связи». */
    private async downNodes(uuids: string[]): Promise<Set<string>> {
        const rows = await this.prisma.waveNodeIncident.findMany({
            where: { nodeUuid: { in: uuids }, status: 'open', kind: 'node_down' },
            select: { nodeUuid: true },
        });
        return new Set(rows.flatMap((row) => (row.nodeUuid ? [row.nodeUuid] : [])));
    }
}
