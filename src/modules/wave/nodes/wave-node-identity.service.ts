import https from 'node:https';
import { TLSSocket } from 'node:tls';

import { Injectable, Logger } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';

import { GetSystemStatsCommand } from '@remnawave/node-contract';

import { IMtlsOptions } from '@common/axios';
import { MtlsSocksProxyAgent } from '@common/axios/mtls-agent';
import { TypedConfigService } from '@common/config/app-config';
import { deriveSni } from '@common/utils';

import { GetNodeJwtCommand } from '@modules/keygen/commands/get-node-jwt/get-node-jwt.command';

import { probeErrorKind, TWaveProbe } from './wave-node-identity.logic';

/** Ответ ноды ждём недолго: проверка идёт рядом с Check-Host и не должна его задерживать. */
const PROBE_TIMEOUT_MS = 8_000;
const MAX_BODY = 64 * 1024;

interface ICredentials {
    jwt: string;
    mtls: IMtlsOptions;
    sni: string | undefined;
}

/**
 * Wave: спросить ноду через указанный адрес её же каналом управления — тем ключом панели, которым Ремна управляет
 * нодами. Каждый раз новое соединение (без повторного использования и без возобновления сеанса), чтобы сертификат
 * пришёл именно с этого адреса. Ничего на ноде не меняет: только «сколько работает сервер».
 */
@Injectable()
export class WaveNodeIdentityService {
    private readonly logger = new Logger(WaveNodeIdentityService.name);
    private credentials: null | Promise<ICredentials> = null;

    constructor(
        private readonly commandBus: CommandBus,
        private readonly config: TypedConfigService,
    ) {}

    public async probe(
        address: string,
        port: null | number,
        proxyUrl: null | string,
    ): Promise<TWaveProbe> {
        let credentials: ICredentials;
        try {
            credentials = await this.load();
        } catch (error) {
            this.logger.warn(`Node identity: no panel keys: ${String(error)}`);
            return { kind: 'no_answer', error: 'no_panel_keys' };
        }
        const { jwt, mtls, sni } = credentials;
        const agent = proxyUrl
            ? new MtlsSocksProxyAgent(proxyUrl, mtls, sni)
            : new https.Agent({
                  ...mtls,
                  checkServerIdentity: () => undefined,
                  rejectUnauthorized: true,
                  minVersion: 'TLSv1.3',
                  servername: sni,
                  keepAlive: false,
                  maxCachedSessions: 0,
              });
        try {
            return await this.request(agent, address, port, jwt);
        } finally {
            agent.destroy();
        }
    }

    private request(
        agent: https.Agent | MtlsSocksProxyAgent,
        address: string,
        port: null | number,
        jwt: string,
    ): Promise<TWaveProbe> {
        return new Promise((resolve) => {
            const started = Date.now();
            let fingerprint: null | string = null;
            let settled = false;
            const done = (result: TWaveProbe) => {
                if (settled) return;
                settled = true;
                resolve(result);
            };
            const remember = (socket: unknown) => {
                const peer = (socket as TLSSocket | null)?.getPeerCertificate?.();
                if (peer?.fingerprint256) fingerprint = peer.fingerprint256;
            };
            const request = https.request(
                {
                    hostname: address,
                    port: port ?? 443,
                    path: GetSystemStatsCommand.url,
                    method: 'GET',
                    agent,
                    headers: { Authorization: `Bearer ${jwt}`, Accept: 'application/json' },
                    timeout: PROBE_TIMEOUT_MS,
                },
                (response) => {
                    remember(response.socket);
                    let body = '';
                    response.setEncoding('utf8');
                    response.on('data', (chunk: string) => {
                        body += chunk;
                        if (body.length > MAX_BODY) request.destroy(new Error('too_large'));
                    });
                    response.on('end', () => {
                        // Защищённое соединение сложилось — значит, это нода этой панели (сертификат подписан её
                        // ключом). Время запуска — если нода сообщила, сколько работает.
                        if (!fingerprint)
                            return done({ kind: 'no_answer', error: 'no_certificate' });
                        let uptime: unknown = null;
                        try {
                            uptime = (
                                JSON.parse(body) as {
                                    response?: { system?: { stats?: { uptime?: unknown } } };
                                }
                            ).response?.system?.stats?.uptime;
                        } catch {
                            uptime = null;
                        }
                        done({
                            kind: 'ok',
                            fingerprint,
                            bootAt:
                                response.statusCode === 200 &&
                                typeof uptime === 'number' &&
                                Number.isFinite(uptime)
                                    ? started - uptime * 1000
                                    : null,
                        });
                    });
                    response.on('error', () => done({ kind: 'no_answer', error: 'read_failed' }));
                },
            );
            request.on('socket', (socket) => socket.once('secureConnect', () => remember(socket)));
            request.on('timeout', () => request.destroy(new Error('timeout')));
            request.on('error', (error) => {
                const kind = probeErrorKind(error);
                const code = (error as { code?: string }).code ?? error.message;
                done(
                    kind === 'foreign'
                        ? { kind: 'foreign', error: String(code).slice(0, 120) }
                        : { kind: 'no_answer', error: String(code).slice(0, 120) },
                );
            });
            request.end();
        });
    }

    /** Ключи панели для нод — как у Ремны при запуске (их не меняют, пока панель работает). */
    private load(): Promise<ICredentials> {
        if (!this.credentials) {
            this.credentials = (async () => {
                const result = await this.commandBus.execute(new GetNodeJwtCommand());
                if (!result.isOk) throw new Error('node keys unavailable');
                const jwt = result.response;
                return {
                    jwt: jwt.jwtToken,
                    mtls: { cert: jwt.clientCert, key: jwt.clientKey, ca: jwt.caCert },
                    sni: this.config.getOrThrow('SERVICE_SNI_VERIFICATION')
                        ? deriveSni(jwt.caCert, jwt.jwtPublicKey)
                        : undefined,
                };
            })();
            this.credentials.catch(() => {
                this.credentials = null;
            });
        }
        return this.credentials;
    }
}
