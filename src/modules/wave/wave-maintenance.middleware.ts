import { NextFunction, Request, Response } from 'express';

import { Injectable, NestMiddleware } from '@nestjs/common';

import { tl } from './wave-language';
import { WaveRestartService } from './wave-restart.service';

/**
 * Wave: пока при восстановлении подменяется база, API отвечает 503 «перезапускаюсь».
 * Без этого проверка входа на оборванной базе отвечала бы 403 — и интерфейс выкидывал бы из панели.
 */
@Injectable()
export class WaveMaintenanceMiddleware implements NestMiddleware {
    constructor(private readonly restart: WaveRestartService) {}

    use(_req: Request, res: Response, next: NextFunction): void {
        if (!this.restart.isMaintenance) {
            next();
            return;
        }
        res.status(503)
            .setHeader('Retry-After', '5')
            .json({
                statusCode: 503,
                message: tl(
                    'The panel is restarting — try again in a few seconds',
                    'Панель перезапускается — повторите через несколько секунд',
                ),
            });
    }
}
