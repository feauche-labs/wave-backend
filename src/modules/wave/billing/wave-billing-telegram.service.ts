import { Injectable } from '@nestjs/common';

import { WaveMonitorTelegramService } from '../monitor/wave-monitor-telegram.service';

/** Wave: напоминания об оплате — тот же отправитель, что у мониторинга, но в чат оплат (раздел «Оплаты нод»). */
@Injectable()
export class WaveBillingTelegramService extends WaveMonitorTelegramService {
    protected readonly chatEnv = 'TELEGRAM_NOTIFY_CRM';
}
