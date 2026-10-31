import { PrismaService } from '@common/database/prisma.service';

/**
 * Wave: «окно оплаты», как в nodeservice. Нода перестала отвечать, а оплата её сервера или аренды уже просрочена
 * или подходит к сроку — подсказываем проверить оплату. Срок в биллинге приблизительный: у провайдера деньги
 * кончаются чуть раньше записанного времени.
 *
 * Правила честности (из nodeservice): учитываются только «Сервер» и «Аренда» — домен, сертификат и «Другое»
 * ноду не роняют; окно — срок прошёл или наступит в ближайшие сутки (для коротких периодов — не больше четверти
 * периода); автоплатёж до срока не учитывается — он продлит сам. Проверок блокировок пока нет, поэтому это
 * подсказка («проверьте оплату»), а не вывод.
 */

export interface IWavePaymentHint {
    itemId: string;
    kind: 'rent' | 'server';
    overdue: boolean;
    paidUntil: string;
    providerName: null | string;
    title: string;
}

const DAY_MS = 86_400_000;
const UNIT_MS: Record<string, number> = {
    day: DAY_MS,
    week: 7 * DAY_MS,
    month: 30.4375 * DAY_MS,
    year: 365.25 * DAY_MS,
};

/** Сколько до срока считается «близко»: сутки, но не больше четверти периода. */
const windowMs = (periodUnit: string, periodCount: number) =>
    periodUnit === 'once' || !UNIT_MS[periodUnit]
        ? DAY_MS
        : Math.min(DAY_MS, (UNIT_MS[periodUnit] * Math.max(1, periodCount)) / 4);

export async function findPaymentHint(
    prisma: PrismaService,
    nodeUuid: string,
    now = new Date(),
): Promise<IWavePaymentHint | null> {
    const items = await prisma.waveBillingItem.findMany({
        where: { archivedAt: null, kind: { in: ['server', 'rent'] } },
        select: {
            id: true,
            kind: true,
            title: true,
            nodes: true,
            paidUntil: true,
            periodUnit: true,
            periodCount: true,
            autoCharge: true,
            providerUuid: true,
        },
    });
    const candidates = items
        .filter((item) =>
            (Array.isArray(item.nodes) ? (item.nodes as { uuid?: string }[]) : []).some(
                (node) => node?.uuid === nodeUuid,
            ),
        )
        .map((item) => {
            const left = item.paidUntil.getTime() - now.getTime();
            return { item, left, overdue: left <= 0 };
        })
        .filter(
            ({ item, left, overdue }) =>
                left <= windowMs(item.periodUnit, item.periodCount) &&
                (overdue || !item.autoCharge),
        )
        // Сначала просроченные (самая давняя), потом ближайший срок.
        .sort((a, b) => a.left - b.left);
    const best = candidates[0];
    if (!best) return null;
    const provider = best.item.providerUuid
        ? await prisma.infraProviders.findUnique({
              where: { uuid: best.item.providerUuid },
              select: { name: true },
          })
        : null;
    return {
        itemId: best.item.id,
        kind: best.item.kind as 'rent' | 'server',
        overdue: best.overdue,
        paidUntil: best.item.paidUntil.toISOString(),
        providerName: provider?.name ?? null,
        title: best.item.title,
    };
}
