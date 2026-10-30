import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';

import { WaveBackupSchedulerService } from './wave-backup-scheduler.service';
import { WaveBackupsDownloadController, WaveBackupsController } from './wave-backups.controller';
import { WaveBackupsService } from './wave-backups.service';

/** Wave: резервные копии для API (кнопки на странице настроек). */
@Module({
    // CqrsModule — для проверки входа (JwtDefaultGuard ищет администратора через QueryBus).
    imports: [CqrsModule],
    controllers: [WaveBackupsController, WaveBackupsDownloadController],
    providers: [WaveBackupsService],
})
export class WaveBackupsModule {}

/** Wave: копии по расписанию — для процесса планировщика. */
@Module({
    providers: [WaveBackupsService, WaveBackupSchedulerService],
})
export class WaveBackupsSchedulerModule {}
