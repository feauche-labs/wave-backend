import axios from 'axios';

import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '@common/database/prisma.service';

import { TWaveBillingCurrency } from './wave-billing.logic';

/** Курс ЦБ РФ на дату: рублей за 1 $ и 1 € и дата, на которую ЦБ установил курс. */
interface ICbrRates {
    /** YYYY-MM-DD */
    date: string;
    eur: number;
    usd: number;
}

/** Курс на дату и момент, когда панель получила его у ЦБ. */
export interface IWaveDayRates extends ICbrRates {
    fetchedAt: Date;
}

const TIMEOUT_MS = 10_000;
/** Курс не старше недели считаем пригодным, если свежий не получить (выходные, сбой сети). */
const STALE_DAYS = 7;
const RETRY_AFTER_FAIL_MS = 30 * 60_000;

/** Дата по Москве (курс ЦБ устанавливается на московскую дату): YYYY-MM-DD. */
export const moscowDate = (at: Date): string =>
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(at);

/** Разбор XML_daily.asp: `<CharCode>USD</CharCode><Nominal>1</Nominal>…<Value>81,1234</Value>`. */
export function parseCbrXml(xml: string): ICbrRates | null {
    const date = /ValCurs[^>]*Date="(\d{2})\.(\d{2})\.(\d{4})"/.exec(xml);
    const pick = (code: string): null | number => {
        const m = new RegExp(
            `<CharCode>${code}</CharCode>\\s*<Nominal>(\\d+)</Nominal>[\\s\\S]*?<Value>([\\d,.]+)</Value>`,
        ).exec(xml);
        if (!m) return null;
        const v = Number((m[2] ?? '').replace(',', '.')) / Number(m[1]);
        return Number.isFinite(v) && v > 0 ? v : null;
    };
    const usd = pick('USD');
    const eur = pick('EUR');
    if (!date || usd === null || eur === null) return null;
    return { usd, eur, date: `${date[3]}-${date[2]}-${date[1]}` };
}

/** Разбор зеркала cbr-xml-daily.ru: `{ Date, Valute: { USD: { Value, Nominal } } }`. */
function parseCbrJson(json: unknown): ICbrRates | null {
    const j = json as {
        Date?: string;
        Valute?: Record<string, { Nominal?: number; Value?: number }>;
    };
    const usd = j.Valute?.USD;
    const eur = j.Valute?.EUR;
    if (!j.Date || !usd?.Value || !eur?.Value) return null;
    return {
        usd: usd.Value / (usd.Nominal || 1),
        eur: eur.Value / (eur.Nominal || 1),
        date: j.Date.slice(0, 10),
    };
}

/**
 * Курс из файла зеркала, действующий на дату. Вечером общий файл уже содержит курс на завтра — тогда берём
 * предыдущий файл (PreviousURL): это и есть курс, действующий сегодня. Курс на дату позже запрошенной не отдаём.
 */
async function mirrorRates(url: string, date: string, hops = 2): Promise<ICbrRates | null> {
    try {
        const { data } = await axios.get<{ PreviousURL?: string }>(url, {
            timeout: TIMEOUT_MS,
            responseType: 'json',
        });
        const r = parseCbrJson(data);
        if (!r) return null;
        if (r.date <= date) return r;
        if (hops <= 0 || !data.PreviousURL) return null;
        const previous = data.PreviousURL.startsWith('//')
            ? `https:${data.PreviousURL}`
            : data.PreviousURL;
        return mirrorRates(previous, date, hops - 1);
    } catch {
        return null;
    }
}

/** Официальный сайт ЦБ, при сбое — зеркало cbr-xml-daily.ru (архив по дате или сегодняшний курс). */
async function fetchCbr(date: string): Promise<ICbrRates | null> {
    const [y, m, d] = date.split('-');
    try {
        const { data } = await axios.get<ArrayBuffer>(
            `https://www.cbr.ru/scripts/XML_daily.asp?date_req=${d}/${m}/${y}`,
            {
                timeout: TIMEOUT_MS,
                responseType: 'arraybuffer',
                headers: { 'user-agent': 'Mozilla/5.0 Wave' },
            },
        );
        const r = parseCbrXml(new TextDecoder('windows-1251').decode(data));
        if (r) return r;
    } catch {
        // ниже — зеркало
    }
    // «Сегодня» — по Москве: с 00:00 до 03:00 МСК дата по UTC ещё вчерашняя.
    const today = moscowDate(new Date()) === date;
    for (const url of [
        `https://www.cbr-xml-daily.ru/archive/${y}/${m}/${d}/daily_json.js`,
        ...(today ? ['https://www.cbr-xml-daily.ru/daily_json.js'] : []),
    ]) {
        const r = await mirrorRates(url, date);
        if (r) return r;
    }
    return null;
}

/**
 * Wave: курсы ЦБ РФ для биллинга. Кэш по дням в wave_billing_rates: один запрос к ЦБ на дату. ЦБ недоступен —
 * последний известный курс не старше недели; иначе null (оплата запишется, рубли досчитает фоновая задача).
 */
@Injectable()
export class WaveBillingRatesService {
    private readonly logger = new Logger(WaveBillingRatesService.name);
    private readonly inflight = new Map<string, Promise<IWaveDayRates | null>>();
    /** Когда ЦБ последний раз не ответил за эту дату: повторяем не чаще раза в полчаса. */
    private readonly failedAt = new Map<string, number>();

    constructor(private readonly prisma: PrismaService) {}

    /** Не удавалось получить сегодняшний курс (для пометки «ЦБ не отвечает»). */
    public failingToday(): boolean {
        const failed = this.failedAt.get(moscowDate(new Date()));
        return failed !== undefined && Date.now() - failed < RETRY_AFTER_FAIL_MS * 2;
    }

    /**
     * Курсы на дату; `fetch: false` — только из кэша (для списков, чтобы не ждать ЦБ). Дата в будущем — курс на
     * сегодня: ЦБ на будущие даты отдаёт последний установленный курс, и в кэше он лёг бы под будущей датой.
     */
    public async ratesOn(at: Date, opts: { fetch?: boolean } = {}): Promise<IWaveDayRates | null> {
        const today = moscowDate(new Date());
        const asked = moscowDate(at);
        const date = asked > today ? today : asked;
        const cached = await this.prisma.waveBillingRate.findFirst({
            where: { date: { lte: date } },
            orderBy: { date: 'desc' },
        });
        if (cached?.date === date) return cached;
        const recentlyFailed = Date.now() - (this.failedAt.get(date) ?? 0) < RETRY_AFTER_FAIL_MS;
        if (opts.fetch !== false && !recentlyFailed) {
            let p = this.inflight.get(date);
            if (!p) {
                p = this.load(date).finally(() => this.inflight.delete(date));
                this.inflight.set(date, p);
            }
            const fresh = await p;
            if (fresh) return fresh;
        }
        if (
            cached &&
            (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${cached.date}T00:00:00Z`)) /
                86_400_000 <=
                STALE_DAYS
        ) {
            return cached;
        }
        return null;
    }

    /** Рублей за единицу валюты; для рублей 1; null — курса нет. */
    public async rate(
        currency: TWaveBillingCurrency,
        at: Date,
        opts: { fetch?: boolean } = {},
    ): Promise<null | number> {
        if (currency === 'RUB') return 1;
        const r = await this.ratesOn(at, opts);
        if (!r) return null;
        return currency === 'USD' ? r.usd : r.eur;
    }

    private async load(date: string): Promise<IWaveDayRates | null> {
        const r = await fetchCbr(date).catch(() => null);
        if (!r || r.date > date) {
            // Курс на дату позже запрошенной (вечером зеркало отдаёт завтрашний) — не тот.
            this.failedAt.set(date, Date.now());
            this.logger.warn(`CBR rate for ${date} is unavailable — next try in 30 minutes`);
            return null;
        }
        this.failedAt.delete(date);
        // Кэшируем под запрошенной датой: на выходных ЦБ отдаёт курс пятницы/субботы — он и действует.
        const fetchedAt = new Date();
        await this.prisma.waveBillingRate.upsert({
            where: { date },
            create: { date, usd: r.usd, eur: r.eur, fetchedAt },
            update: { usd: r.usd, eur: r.eur, fetchedAt },
        });
        return { usd: r.usd, eur: r.eur, date, fetchedAt };
    }
}
