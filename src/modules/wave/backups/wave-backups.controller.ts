import { Response } from 'express';
import { tmpdir } from 'node:os';

import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Param,
    Post,
    Put,
    Query,
    Res,
    UploadedFile,
    UseFilters,
    UseGuards,
    UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiExcludeController } from '@nestjs/swagger';

import { GetJWTPayload } from '@common/decorators/get-jwt-payload';
import { Roles } from '@common/decorators/roles/roles';
import { HttpExceptionFilter } from '@common/exception/http-exception.filter';
import { JwtDefaultGuard } from '@common/guards/jwt-guards/def-jwt-guard';
import { RolesGuard } from '@common/guards/roles';
import { ROLE } from '@libs/contracts/constants';

import type { IJWTAuthPayload } from '@modules/auth/interfaces';

import { tl } from '../wave-language';
import { WaveBackupsService } from './wave-backups.service';

/** Файл, который принял multer (своё описание — пакета @types/multer в зависимостях нет). */
interface IUploadedFile {
    originalname: string;
    path: string;
    size: number;
}

/** Wave: резервные копии на странице настроек. Только администратор. */
@ApiExcludeController()
@Roles(ROLE.ADMIN)
@UseGuards(JwtDefaultGuard, RolesGuard)
@UseFilters(HttpExceptionFilter)
@Controller('wave/backups')
export class WaveBackupsController {
    constructor(private readonly backups: WaveBackupsService) {}

    @Get()
    @HttpCode(HttpStatus.OK)
    async overview() {
        const [items, settings, job, storage, tools, nextAt] = await Promise.all([
            this.backups.list(),
            this.backups.getSettings(),
            this.backups.getJob(),
            this.backups.storageInfo(),
            this.backups.tools(),
            this.backups.nextRunAt(),
        ]);
        return {
            response: {
                items,
                // Пароль копий наружу не отдаём — только есть ли он.
                settings: { ...settings, password: undefined, hasPassword: !!settings.password },
                job,
                storage,
                tools,
                nextAt,
            },
        };
    }

    @Post()
    @HttpCode(HttpStatus.OK)
    async create() {
        await this.backups.create('manual', { wait: false });
        return { response: { started: true } };
    }

    @Put('settings')
    @HttpCode(HttpStatus.OK)
    async saveSettings(@Body() body: Record<string, unknown>) {
        const settings = await this.backups.saveSettings(body ?? {});
        return { response: { ...settings, password: undefined, hasPassword: !!settings.password } };
    }

    @Delete(':name')
    @HttpCode(HttpStatus.OK)
    async remove(@Param('name') name: string) {
        await this.backups.remove(name);
        return { response: { deleted: true } };
    }

    /** Одноразовая ссылка на скачивание — браузер качает файл сам. */
    @Post(':name/link')
    @HttpCode(HttpStatus.OK)
    link(@Param('name') name: string) {
        return { response: { url: this.backups.downloadLink(name) } };
    }

    @Post('upload')
    @HttpCode(HttpStatus.OK)
    @UseInterceptors(
        FileInterceptor('file', { dest: tmpdir(), limits: { fileSize: 4 * 1024 ** 3, files: 1 } }),
    )
    async upload(@UploadedFile() file: IUploadedFile | undefined) {
        if (!file) throw new BadRequestException(tl('Choose a file', 'Выберите файл'));
        return { response: await this.backups.upload(file.path, file.originalname) };
    }

    @Post(':name/restore')
    @HttpCode(HttpStatus.OK)
    async restore(
        @Param('name') name: string,
        @Body() body: { adminPassword?: unknown; confirm?: unknown; password?: unknown },
        @GetJWTPayload() user: IJWTAuthPayload,
    ) {
        // Восстанавливать может только вошедший администратор, не токен API.
        if (user?.role !== ROLE.ADMIN || !user.uuid) {
            throw new BadRequestException(
                tl(
                    'Restore is available only after logging in',
                    'Восстановление доступно только после входа в панель',
                ),
            );
        }
        await this.backups.restore(name, body ?? {}, user.uuid);
        return { response: { started: true } };
    }
}

/** Скачивание по подписанной ссылке на минуту — без входа (подпись проверяет сервис). */
@ApiExcludeController()
@UseFilters(HttpExceptionFilter)
@Controller('wave/backups/download')
export class WaveBackupsDownloadController {
    constructor(private readonly backups: WaveBackupsService) {}

    @Get(':name')
    download(
        @Param('name') name: string,
        @Query('expires') expires: string,
        @Query('signature') signature: string,
        @Res() res: Response,
    ) {
        const { stream } = this.backups.openDownload(name, expires ?? '', signature ?? '');
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        res.setHeader('Cache-Control', 'no-store');
        stream.pipe(res);
    }
}
