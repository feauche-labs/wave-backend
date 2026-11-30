import { NextFunction, Request, Response } from 'express';

import { Logger } from '@nestjs/common';

import { isDevelopment } from '@common/utils/startup-app';

const logger = new Logger('ProxyCheckMiddleware');

// Wave: адреса движка Limiter (мост и подписанные события) — только с 127.0.0.1 / ::1.
const LIMITER_PATHS = ['/api/wave/limiter/bridge/', '/api/wave/limiter/webhook'];

export function isLimiterLoopback(req: Request): boolean {
    const peer = req.socket?.remoteAddress;
    const loopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    const path = req.path.toLowerCase();
    return (
        loopback &&
        LIMITER_PATHS.some(
            (prefix) => path === prefix.replace(/\/$/, '') || path.startsWith(prefix),
        )
    );
}

export function proxyCheckMiddleware(req: Request, res: Response, next: NextFunction) {
    if (isDevelopment()) {
        return next();
    }

    // Wave: движок Limiter ходит в панель изнутри контейнера (127.0.0.1) — без обратного прокси.
    // Смотрим на сам TCP-адрес, а не на заголовки; секрет проверяют контроллеры.
    if (isLimiterLoopback(req)) {
        return next();
    }

    const isProxy = Boolean(req.headers['x-forwarded-for']);
    const isHttps = Boolean(req.headers['x-forwarded-proto'] === 'https');

    if (!isHttps || !isProxy) {
        logger.debug(
            `X-Forwarded-For: ${req.headers['x-forwarded-for']}, X-Forwarded-Proto: ${req.headers['x-forwarded-proto']}`,
        );

        res.socket?.destroy();
        logger.error('Reverse proxy and HTTPS are required.');
        return;
    }

    return next();
}
