import {
  BadRequestException,
  Get,
  Body,
  Controller,
  Delete,
  Param,
  ParseIntPipe,
  NotFoundException,
  Patch,
  Post,

  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { Transform } from 'class-transformer';
import { extname } from 'path';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'fs';
import { rm } from 'fs/promises';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { MASTERS_DIR } from './media.constants';
import { CatalogCacheInvalidator } from './catalog-cache';
import { MediaService } from './media.service';
import { movieInput } from './media-input';
import { discardImage, imageUploadOptions, storeImage } from './image-upload';

class DictionaryDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString()
  @Length(1, 255)
  name!: string;
}

class ActorDto extends DictionaryDto {
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  photoUrl?: string;
}

/** ТЗ 4.5.1: MP4 (H.264/H.265 and AAC), or WebM. */
const videoFilter = (_req: any, file: Express.Multer.File, cb: any) => {
  if (/\.(mp4|webm)$/i.test(file.originalname)) cb(null, true);
  else cb(new BadRequestException('Only MP4 and WebM videos are allowed'), false);
};

/** Admin endpoints to create and edit movies, upload video and manage genres, actors, countries and directors. */
@Controller('media')
@UseGuards(JwtAuthGuard, RolesGuard)
@UseInterceptors(CatalogCacheInvalidator)
export class AdminMediaController {
  constructor(private mediaService: MediaService) {}

  // saves the poster file or a poster URL and validates it
  private async savePoster(file: Express.Multer.File | undefined, body: Record<string, unknown>, id?: number) {
    movieInput(body, id === undefined);
    await storeImage(file, 'poster');
    try {
      return id === undefined
        ? await this.mediaService.createMovie(body, file?.filename)
        : await this.mediaService.updateMovie(id, body, file?.filename);
    } catch (error) {
      if (file?.filename && !await this.mediaService.posterIsUsed(file.filename).catch(() => true)) await discardImage(file);
      throw error;
    }
  }

  /** Creates a movie. */
  @Post()
  @Roles('admin')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  create(@UploadedFile() file: Express.Multer.File | undefined, @Body() body: Record<string, unknown>) {
    return this.savePoster(file, body);
  }

  /** Edits a movie. */
  @Patch(':id')
  @Roles('admin')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  update(@Param('id', ParseIntPipe) id: number, @UploadedFile() file: Express.Multer.File | undefined, @Body() body: Record<string, unknown>) {
    return this.savePoster(file, body, id);
  }

  /**
   * Master video upload (single source): stored in storage/masters and fed to
   * the background transcoder, which renders 480p/720p/1080p variants.
   */
  @Post(':id/master-video')
  @Roles('admin')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          mkdirSync(MASTERS_DIR, { recursive: true });
          cb(null, MASTERS_DIR);
        },
        filename: (_req, file, cb) => {
          cb(null, `${randomUUID()}-master${extname(file.originalname)}`);
        },
      }),
      fileFilter: videoFilter,
      limits: { fileSize: 8 * 1024 * 1024 * 1024 },
    }),
  )
  async uploadMasterVideo(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('Master video file is required');
    }
    try { return await this.mediaService.attachMasterVideo(id, file.filename); }
    catch (error) {
      // A failure serializing the response can happen after enqueue commits.
      // Never remove a source already owned by a movie or a durable job.
      const owned = await this.mediaService.getMovieEntity(id)
        .then(movie => movie.masterVideo === file.filename || movie.pendingMasterVideo === file.filename)
        .catch(failure => !(failure instanceof NotFoundException));
      if (!owned) await rm(file.path, { force: true });
      throw error;
    }
  }

  /** Live transcode state for admin polling. */
  @Get(':id/transcode')
  @Roles('admin')
  transcodeStatus(@Param('id', ParseIntPipe) id: number) {
    return this.mediaService.transcodeJob(id);
  }

  /** Deletes a movie with its files. */
  @Delete(':id')
  @Roles('admin')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.mediaService.removeMovie(id);
  }

  @Post('genres')
  @Roles('admin')
  createGenre(@Body() dto: DictionaryDto) {
    return this.mediaService.createGenre(dto.name);
  }

  @Patch('genres/:id')
  @Roles('admin')
  updateGenre(@Param('id', ParseIntPipe) id: number, @Body() dto: DictionaryDto) {
    return this.mediaService.updateGenre(id, dto.name);
  }

  @Delete('genres/:id')
  @Roles('admin')
  async deleteGenre(@Param('id', ParseIntPipe) id: number) {
    await this.mediaService.deleteGenre(id);
  }

  @Post('actors')
  @Roles('admin')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  async createActor(@Body() dto: ActorDto, @UploadedFile() file?: Express.Multer.File) {
    const photoUrl = await storeImage(file, 'actor');
    try { return await this.mediaService.createActor(dto.name, photoUrl ?? dto.photoUrl); }
    catch (error) { await discardImage(file); throw error; }
  }

  @Patch('actors/:id')
  @Roles('admin')
  @UseInterceptors(FileInterceptor('file', imageUploadOptions))
  async updateActor(@Param('id', ParseIntPipe) id: number, @Body() dto: ActorDto, @UploadedFile() file?: Express.Multer.File) {
    const photoUrl = await storeImage(file, 'actor');
    try { return await this.mediaService.updateActor(id, dto.name, photoUrl ?? dto.photoUrl); }
    catch (error) { await discardImage(file); throw error; }
  }

  @Delete('actors/:id')
  @Roles('admin')
  async deleteActor(@Param('id', ParseIntPipe) id: number) {
    await this.mediaService.deleteActor(id);
  }

  // ----- countries (FR-38) -----
  @Post('countries')
  @Roles('admin')
  createCountry(@Body() dto: DictionaryDto) {
    return this.mediaService.createCountry(dto.name);
  }

  @Patch('countries/:id')
  @Roles('admin')
  updateCountry(@Param('id', ParseIntPipe) id: number, @Body() dto: DictionaryDto) {
    return this.mediaService.updateCountry(id, dto.name);
  }

  @Delete('countries/:id')
  @Roles('admin')
  async deleteCountry(@Param('id', ParseIntPipe) id: number) {
    await this.mediaService.deleteCountry(id);
  }

  // ----- directors (FR-39) -----
  @Post('directors')
  @Roles('admin')
  createDirector(@Body() dto: DictionaryDto) {
    return this.mediaService.createDirector(dto.name);
  }

  @Patch('directors/:id')
  @Roles('admin')
  updateDirector(@Param('id', ParseIntPipe) id: number, @Body() dto: DictionaryDto) {
    return this.mediaService.updateDirector(id, dto.name);
  }

  @Delete('directors/:id')
  @Roles('admin')
  async deleteDirector(@Param('id', ParseIntPipe) id: number) {
    await this.mediaService.deleteDirector(id);
  }
}
