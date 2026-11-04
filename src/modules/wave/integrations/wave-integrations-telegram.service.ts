import { Injectable } from '@nestjs/common';

import { WaveMonitorTelegramService } from '../monitor/wave-monitor-telegram.service';

/** Wave: сообщения интеграций (замены DNS-записей) — в чат раздела «Интеграции» в настройках уведомлений. */
@Injectable()
export class WaveIntegrationsTelegramService extends WaveMonitorTelegramService {
    protected readonly chatEnv = 'TELEGRAM_NOTIFY_INTEGRATIONS';
}
