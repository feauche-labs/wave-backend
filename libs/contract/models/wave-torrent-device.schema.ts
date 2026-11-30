import { z } from 'zod';

/**
 * Wave: вероятное устройство в отчёте Torrent Blocker (идея — RemnaDrop, AGPL).
 * IP отчёта сравнивается с IP HWID-устройств пользователя и запросов подписки за ±24 часа от события.
 * Устройство называется, только когда совпало ровно одно, и это «вероятно», а не «точно»:
 * один IP бывает у нескольких устройств (общий NAT, мобильный оператор, прокси).
 */
const WaveTorrentDeviceItemSchema = z.object({
    hwid: z.string(),
    platform: z.string().nullable(),
    model: z.string().nullable(),
    userAgent: z.string().nullable(),
});

export const WaveTorrentDeviceSchema = z.object({
    /** probable — с этого IP было ровно одно устройство; unknown — ни одного или несколько. */
    status: z.enum(['probable', 'unknown']),
    device: WaveTorrentDeviceItemSchema.nullable(),
    /** Сколько устройств пользователя было с этим IP в окне. */
    candidates: z.number().int().nonnegative(),
    /** Всего HWID-устройств у пользователя и первые из них — когда устройство не определено. */
    knownDeviceCount: z.number().int().nonnegative(),
    knownDevices: z.array(WaveTorrentDeviceItemSchema),
    /** Приложение (User-Agent), запрашивавшее подписку с этого IP, — если оно одно. */
    subscriptionClient: z.string().nullable(),
    windowHours: z.number().int().positive(),
});

export type TWaveTorrentDevice = z.infer<typeof WaveTorrentDeviceSchema>;
