import axios from 'axios';
import { promises as dns } from 'node:dns';
import { connect as netConnect, isIP } from 'node:net';
import { checkServerIdentity, connect as tlsConnect, PeerCertificate } from 'node:tls';

import { Injectable, Logger } from '@nestjs/common';

import {
    certProblem,
    DAY_MS,
    isCloudflare,
    IWaveCertCheck,
    IWaveCertInfo,
    parseRdap,
    parseWhois,
    TWaveCertError,
} from './wave-domains.logic';

const TIMEOUT_MS = 10_000;
/** Сколько адресов имени проверять (IPv4; IPv6 — только если IPv4 нет: у сервера панели его может не быть). */
const MAX_ADDRESSES = 4;
const RDAP_BOOTSTRAP = 'https://data.iana.org/rdap/dns.json';
/** Ответ WHOIS длиннее не читаем. */
const WHOIS_MAX_BYTES = 64 * 1024;
/** Зоны без RDAP с известным сервером WHOIS (.ru, .su, .рф — Координационный центр). */
const WHOIS_SERVERS: Record<string, string> = {
    ru: 'whois.tcinet.ru',
    su: 'whois.tcinet.ru',
    'xn--p1ai': 'whois.tcinet.ru',
};

export type TWaveZoneSource = 'error' | 'missing' | 'none' | 'rdap' | 'whois';

export interface IWaveRegistration {
    expiresAt: null | string;
    registrar: null | string;
    source: TWaveZoneSource;
}

const empty = (address: null | string): IWaveCertCheck => ({
    address,
    addresses: address ? 1 : 0,
    at: new Date().toISOString(),
    cert: null,
    cloudflare: isCloudflare(address),
    error: null,
    nameOk: false,
    trustError: null,
});

function errorKind(error: NodeJS.ErrnoException): TWaveCertError {
    const code = error.code ?? '';
    if (code === 'ECONNREFUSED') return 'refused';
    if (['EHOSTDOWN', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'].includes(code)) return 'timeout';
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
    if (
        code === 'ECONNRESET' ||
        code === 'EPROTO' ||
        code.startsWith('ERR_SSL') ||
        code.startsWith('ERR_TLS') ||
        /tls|ssl|socket disconnected/i.test(error.message)
    )
        return 'tls';
    return 'other';
}

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

function certInfo(peer: PeerCertificate): IWaveCertInfo | null {
    const notAfter = Date.parse(peer.valid_to);
    const notBefore = Date.parse(peer.valid_from);
    if (!Number.isFinite(notAfter) || !Number.isFinite(notBefore)) return null;
    const names = (peer.subjectaltname ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.startsWith('DNS:'))
        .map((part) => part.slice(4).toLowerCase());
    const commonName = first(peer.subject?.CN);
    return {
        notBefore: new Date(notBefore).toISOString(),
        notAfter: new Date(notAfter).toISOString(),
        issuer: (first(peer.issuer?.O) || first(peer.issuer?.CN) || '—').slice(0, 120),
        names: (names.length ? names : commonName ? [commonName.toLowerCase()] : []).slice(0, 50),
        fingerprint: peer.fingerprint256 ?? '',
        selfSigned: JSON.stringify(peer.issuer) === JSON.stringify(peer.subject),
    };
}

/** Худший итог из адресов имени: беда раньше, потом — сертификат, что кончится раньше. */
function worst(checks: IWaveCertCheck[]): IWaveCertCheck {
    const now = Date.now();
    return [...checks].sort((a, b) => {
        const pa = certProblem(a, 'front', now) ? 0 : 1;
        const pb = certProblem(b, 'front', now) ? 0 : 1;
        if (pa !== pb) return pa - pb;
        const ea = a.cert ? Date.parse(a.cert.notAfter) : 0;
        const eb = b.cert ? Date.parse(b.cert.notAfter) : 0;
        return ea - eb;
    })[0];
}

/**
 * Wave: проверки раздела «Домены» по сети — сертификат (заходим как браузер: TLS с именем домена, сертификат
 * читаем без проверки доверия, доверие и имя — отдельно) и срок регистрации из открытой справки реестра: RDAP по
 * таблице IANA, у зон без RDAP — WHOIS.
 */
@Injectable()
export class WaveDomainsCheckService {
    private readonly logger = new Logger(WaveDomainsCheckService.name);
    private bootstrap: { at: number; servers: Map<string, string> } | null = null;
    private readonly whoisServers = new Map<string, null | string>();

    /** Что видят посетители: все адреса имени (до 4), итог — худший. */
    public async front(name: string, port: number): Promise<IWaveCertCheck> {
        let addresses: string[];
        try {
            const found = await dns.lookup(name, { all: true, verbatim: true });
            addresses = [...new Set(found.map((row) => row.address))];
        } catch {
            return { ...empty(null), error: 'dns' };
        }
        const v4 = addresses.filter((address) => isIP(address) === 4);
        const pool = v4.length ? v4 : addresses;
        if (!pool.length) return { ...empty(null), error: 'dns' };
        // У Cloudflare все адреса отдают один сертификат — хватит одного.
        const targets = pool.every(isCloudflare) ? pool.slice(0, 1) : pool.slice(0, MAX_ADDRESSES);
        const checks = await Promise.all(targets.map((address) => this.probe(address, port, name)));
        return { ...worst(checks), addresses: addresses.length };
    }

    /** Сертификат на самом сервере: адрес (IP или имя сервера), а имя в TLS — домена. */
    public async server(target: string, port: number, name: string): Promise<IWaveCertCheck> {
        let address = target;
        if (!isIP(target)) {
            try {
                address = (await dns.lookup(target)).address;
            } catch {
                return { ...empty(null), error: 'dns' };
            }
        }
        return this.probe(address, port, name);
    }

    /** Срок регистрации зоны: RDAP, а если у зоны его нет или он не ответил — WHOIS. */
    public async registration(zone: string): Promise<IWaveRegistration> {
        const tld = zone.split('.').pop() ?? '';
        const base = await this.rdapBase(tld);
        // Обрыв соединения у RDAP бывает — один повтор, потом WHOIS.
        for (let attempt = 0; base && attempt < 2; attempt++) {
            try {
                const { data, status } = await axios.get(
                    `${base}domain/${encodeURIComponent(zone)}`,
                    {
                        timeout: TIMEOUT_MS,
                        headers: { Accept: 'application/rdap+json, application/json' },
                        validateStatus: (code) => code === 200 || code === 404,
                    },
                );
                if (status === 404) return { source: 'missing', expiresAt: null, registrar: null };
                const parsed = parseRdap(data);
                return { ...parsed, source: parsed.expiresAt ? 'rdap' : 'none' };
            } catch (error) {
                this.logger.debug(`RDAP ${zone}: ${message(error)}`);
                // Ответил, но не так (5xx, 429) — повтор не поможет.
                if (axios.isAxiosError(error) && error.response) break;
                await new Promise((resolve) => setTimeout(resolve, 1_000));
            }
        }
        try {
            const server = await this.whoisServer(tld);
            if (!server)
                return { source: base ? 'error' : 'none', expiresAt: null, registrar: null };
            const parsed = parseWhois(await whois(server, zone));
            if (!parsed.found) return { source: 'missing', expiresAt: null, registrar: null };
            return {
                expiresAt: parsed.expiresAt,
                registrar: parsed.registrar,
                source: parsed.expiresAt ? 'whois' : 'none',
            };
        } catch (error) {
            this.logger.debug(`WHOIS ${zone}: ${message(error)}`);
            return { source: 'error', expiresAt: null, registrar: null };
        }
    }

    /** Сбой соединения бывает случайным (обрыв, перегруженный сервер) — один повтор, чтобы не врать «не открылся». */
    private async probe(
        address: string,
        port: number,
        servername: string,
    ): Promise<IWaveCertCheck> {
        const first = await this.probeOnce(address, port, servername);
        if (!first.error) return first;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        return this.probeOnce(address, port, servername);
    }

    private probeOnce(address: string, port: number, servername: string): Promise<IWaveCertCheck> {
        return new Promise((resolve) => {
            let done = false;
            const socket = tlsConnect({
                host: address,
                port,
                servername,
                // Нужен и негодный сертификат — чтобы сказать, что с ним. Ничего, кроме рукопожатия, не отправляем;
                // доверие (authorized) и имя (checkServerIdentity) проверяем сами ниже.
                rejectUnauthorized: false,
                ALPNProtocols: ['h2', 'http/1.1'],
            });
            const finish = (result: Partial<IWaveCertCheck>) => {
                if (done) return;
                done = true;
                socket.destroy();
                resolve({ ...empty(address), ...result });
            };
            socket.setTimeout(TIMEOUT_MS, () => finish({ error: 'timeout' }));
            socket.once('secureConnect', () => {
                const peer = socket.getPeerCertificate(false);
                const cert = peer && Object.keys(peer).length ? certInfo(peer) : null;
                if (!cert) return finish({ error: 'tls' });
                finish({
                    cert,
                    nameOk: !checkServerIdentity(servername, peer),
                    trustError: socket.authorized
                        ? null
                        : String(socket.authorizationError ?? 'UNKNOWN'),
                });
            });
            socket.on('error', (error: NodeJS.ErrnoException) =>
                finish({ error: errorKind(error) }),
            );
        });
    }

    /** Адрес RDAP зоны по таблице IANA (сутки в памяти; не скачалась — прежняя или никакой). */
    private async rdapBase(tld: string): Promise<null | string> {
        if (!this.bootstrap || Date.now() - this.bootstrap.at > DAY_MS) {
            try {
                const { data } = await axios.get<{ services?: unknown }>(RDAP_BOOTSTRAP, {
                    timeout: TIMEOUT_MS,
                });
                const servers = new Map<string, string>();
                for (const service of Array.isArray(data.services) ? data.services : []) {
                    const [tlds, urls] = Array.isArray(service) ? service : [];
                    const url = (Array.isArray(urls) ? urls : []).find(
                        (item: unknown) => typeof item === 'string' && item.startsWith('https://'),
                    ) as string | undefined;
                    if (!url || !Array.isArray(tlds)) continue;
                    for (const item of tlds)
                        if (typeof item === 'string')
                            servers.set(item.toLowerCase(), url.endsWith('/') ? url : `${url}/`);
                }
                if (servers.size) this.bootstrap = { at: Date.now(), servers };
            } catch (error) {
                this.logger.debug(`RDAP bootstrap: ${message(error)}`);
            }
        }
        return this.bootstrap?.servers.get(tld) ?? null;
    }

    /** Сервер WHOIS зоны: известный или из whois.iana.org (запоминаем, в том числе «нет»). */
    private async whoisServer(tld: string): Promise<null | string> {
        if (WHOIS_SERVERS[tld]) return WHOIS_SERVERS[tld];
        if (this.whoisServers.has(tld)) return this.whoisServers.get(tld) ?? null;
        const answer = await whois('whois.iana.org', tld);
        const server = /^whois:\s*(\S+)/im.exec(answer)?.[1]?.toLowerCase() ?? null;
        this.whoisServers.set(tld, server);
        return server;
    }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Запрос WHOIS (порт 43): строка запроса — ответ текстом, не длиннее 64 КБ, 10 секунд. */
function whois(server: string, query: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const socket = netConnect({ host: server, port: 43 });
        socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error('WHOIS timeout')));
        socket.once('connect', () => socket.write(`${query}\r\n`));
        socket.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > WHOIS_MAX_BYTES) return socket.destroy();
            chunks.push(chunk);
        });
        socket.on('error', reject);
        socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
}
