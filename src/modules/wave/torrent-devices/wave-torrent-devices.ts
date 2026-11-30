import { isIP } from 'node:net';

import { Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';
import { TWaveTorrentDevice } from '@libs/contracts/models/wave-torrent-device.schema';

import { ExtendedTorrentBlockerReportEntity } from '@modules/node-plugins/entities';
import { ITorrentBlockerReport } from '@modules/node-plugins/interfaces';

/**
 * Wave: «какое устройство» в отчётах Torrent Blocker (перенесено из RemnaDrop, AGPL).
 *
 * У отчёта есть только IP. Сравниваем его с IP, с которого HWID-устройства пользователя последний раз
 * брали подписку, и с IP запросов подписки. Окно одно для обоих — ±24 часа от события: мобильный IP
 * живёт недолго, а приложения обновляют подписку хотя бы раз в сутки. Устройство называем, только когда
 * совпало ровно одно; это «вероятно», а не «точно».
 */

export const WINDOW_HOURS = 24;
const WINDOW_MS = WINDOW_HOURS * 3_600_000;
/** Устройство должно было появиться до события (с небольшим запасом на расхождение часов). */
const CREATED_SLACK_MS = 5 * 60_000;
const KNOWN_DEVICES_SHOWN = 5;
/** Сколько запросов подписки читать на одну страницу отчётов — с запасом, но без перебора таблицы. */
const REQUESTS_LIMIT = 5_000;

interface IDeviceRow {
    createdAt: Date;
    deviceModel: null | string;
    hwid: string;
    platform: null | string;
    requestIp: null | string;
    updatedAt: Date;
    userAgent: null | string;
    userId: bigint;
}

interface IRequestRow {
    requestAt: Date;
    requestIp: null | string;
    userAgent: null | string;
    userId: bigint;
}

/** IP в одном виде: «::ffff:1.2.3.4» → «1.2.3.4», IPv6 — в краткой записи. Не IP — null. */
export function normalizeIp(value: null | string | undefined): null | string {
    if (!value) return null;
    let ip = value.trim();
    if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) ip = ip.slice(7);
    if (isIP(ip) === 4) return ip;
    if (isIP(ip) === 6) return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
    return null;
}

const near = (time: Date, at: Date) => Math.abs(time.getTime() - at.getTime()) <= WINDOW_MS;

const toItem = (device: IDeviceRow) => ({
    hwid: device.hwid,
    platform: device.platform,
    model: device.deviceModel,
    userAgent: device.userAgent,
});

/** Чистая логика: устройство и приложение подписки для одного отчёта. */
export function attributeTorrentDevice(
    reportIp: string,
    at: Date,
    devices: IDeviceRow[],
    requests: IRequestRow[],
): TWaveTorrentDevice {
    const ip = normalizeIp(reportIp);
    const candidates =
        ip === null
            ? []
            : devices.filter(
                  (device) =>
                      normalizeIp(device.requestIp) === ip &&
                      device.createdAt.getTime() <= at.getTime() + CREATED_SLACK_MS &&
                      near(device.updatedAt, at),
              );
    const agents =
        ip === null
            ? []
            : [
                  ...new Set(
                      requests
                          .filter(
                              (request) =>
                                  normalizeIp(request.requestIp) === ip &&
                                  near(request.requestAt, at),
                          )
                          .map((request) => request.userAgent)
                          .filter((agent): agent is string => !!agent),
                  ),
              ];
    const device = candidates.length === 1 ? toItem(candidates[0]) : null;

    return {
        status: device ? 'probable' : 'unknown',
        device,
        candidates: candidates.length,
        knownDeviceCount: devices.length,
        knownDevices: device ? [] : devices.slice(0, KNOWN_DEVICES_SHOWN).map(toItem),
        subscriptionClient: agents.length === 1 ? agents[0] : null,
        windowHours: WINDOW_HOURS,
    };
}

const logger = new Logger('WaveTorrentDevices');

/**
 * Дописывает report.waveDevice каждому отчёту страницы. Два запроса к базе на всю страницу.
 * Ошибка здесь не ломает список отчётов — просто не будет колонки «Устройство».
 */
export async function waveAttachTorrentDevices(
    prisma: PrismaService,
    records: ExtendedTorrentBlockerReportEntity[],
): Promise<void> {
    if (!records.length) return;
    try {
        await attachAll(prisma, records);
    } catch (error) {
        logger.warn(`Device attribution skipped: ${error}`);
    }
}

async function attachAll(
    prisma: PrismaService,
    records: ExtendedTorrentBlockerReportEntity[],
): Promise<void> {
    const timeOf = (record: ExtendedTorrentBlockerReportEntity) => {
        const report = record.report as unknown as ITorrentBlockerReport;
        const time = new Date(report.actionReport?.processedAt ?? record.createdAt);
        return Number.isFinite(time.getTime()) ? time : record.createdAt;
    };
    const userIds = [...new Set(records.map((record) => record.userId))];
    const times = records.map((record) => timeOf(record).getTime());

    const [devices, requests] = await Promise.all([
        prisma.hwidUserDevices.findMany({
            where: { userId: { in: userIds } },
            orderBy: { updatedAt: 'desc' },
            select: {
                userId: true,
                hwid: true,
                platform: true,
                deviceModel: true,
                userAgent: true,
                requestIp: true,
                createdAt: true,
                updatedAt: true,
            },
        }),
        prisma.userSubscriptionRequestHistory.findMany({
            where: {
                userId: { in: userIds },
                requestIp: { not: null },
                requestAt: {
                    gte: new Date(Math.min(...times) - WINDOW_MS),
                    lte: new Date(Math.max(...times) + WINDOW_MS),
                },
            },
            orderBy: { requestAt: 'desc' },
            take: REQUESTS_LIMIT,
            select: { userId: true, requestIp: true, userAgent: true, requestAt: true },
        }),
    ]);

    for (const record of records) {
        const report = record.report as unknown as ITorrentBlockerReport;
        if (!report?.actionReport?.ip) continue;
        report.waveDevice = attributeTorrentDevice(
            report.actionReport.ip,
            timeOf(record),
            devices.filter((device) => device.userId === record.userId),
            requests.filter((request) => request.userId === record.userId),
        );
    }
}
