import { z } from 'zod';

import { tl } from '../wave-language';
import {
    WAVE_BILLING_CURRENCIES,
    WAVE_BILLING_KINDS,
    WAVE_BILLING_PERIOD_UNITS,
} from './wave-billing.logic';

/** Сумма в рублях/долларах/евро (не в копейках) — удобнее для формы. */
const amount = z.number().min(0).max(100_000_000);
const iso = z.iso.datetime({ offset: true });

/** Wave: создание и изменение оплаты. */
export const waveBillingUpsertSchema = z.object({
    kind: z.enum(WAVE_BILLING_KINDS),
    title: z
        .string()
        .trim()
        .min(1, { error: () => tl('Enter a title', 'Укажите название') })
        .max(120),
    providerUuid: z.uuid().nullable(),
    nodeUuids: z.array(z.uuid()).max(20).default([]),
    domain: z.string().trim().max(253).nullable().default(null),
    amount,
    currency: z.enum(WAVE_BILLING_CURRENCIES),
    periodUnit: z.enum(WAVE_BILLING_PERIOD_UNITS),
    periodCount: z.number().int().min(1).max(1000),
    paidUntil: iso,
    autoCharge: z.boolean(),
    remindDays: z.number().int().min(0).max(60).nullable(),
    note: z.string().trim().max(1000).nullable().default(null),
});
export type TWaveBillingUpsert = z.infer<typeof waveBillingUpsertSchema>;

/** «Продлить»: ровно одно из — период карточки, число дней, точная дата; с учётом суммы или только дата. */
export const waveBillingExtendSchema = z
    .object({
        period: z.boolean().optional(),
        days: z.number().int().min(1).max(3650).optional(),
        until: iso.optional(),
        count: z.boolean(),
        amount: amount.optional(),
    })
    .refine(
        (v) =>
            [v.period, v.days, v.until].filter((x) => x !== undefined && x !== false).length === 1,
        {
            error: () =>
                tl(
                    'Specify one of: the period, a number of days or a date',
                    'Укажите одно: период, число дней или дату',
                ),
        },
    );
export type TWaveBillingExtend = z.infer<typeof waveBillingExtendSchema>;

export const waveBillingPaymentUpdateSchema = z.object({
    paidAt: iso.optional(),
    amount: amount.optional(),
});

export const waveBillingArchiveSchema = z.object({ archived: z.boolean() });

export const waveBillingNoteSchema = z.object({
    note: z.string().trim().max(2000).nullable(),
});

/** Превью иконки провайдера: сайт и, по желанию, своя ссылка на картинку. */
export const waveProviderIconPreviewSchema = z.object({
    siteUrl: z.string().trim().max(500).default(''),
    iconUrl: z.string().trim().max(1000).nullable().optional(),
});

/** Найти иконку заново: iconUrl — своя ссылка; null — искать на сайте; нет поля — как было. */
export const waveProviderIconRefreshSchema = z.object({
    iconUrl: z.string().trim().max(1000).nullable().optional(),
});
