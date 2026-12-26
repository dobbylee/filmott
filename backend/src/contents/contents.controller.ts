import { ContentCatalogService } from './services/content-catalog.service';
import { ContentIndexingService } from './services/content-indexing.service';
import { AdultContentService } from './services/adult-content.service';
import { ContentDiscoveryService } from './services/content-discovery.service';
import { PersonCatalogService } from './services/person-catalog.service';
import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Query,
  Body,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  BadRequestException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { OTT_HUB_PROVIDERS } from '../common/ott-providers';
import { isGoogleSitemapCohort } from './services/content-indexing.service';
import { SearchContentsDto } from './dto/search-contents.dto';
import { DiscoverContentsDto } from './dto/discover-contents.dto';
import { ToggleAdultDto } from './dto/toggle-adult.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../users/enums/user-role.enum';

@Controller('contents')
export class ContentsController {
  constructor(
    private readonly catalogService: ContentCatalogService,
    private readonly indexingService: ContentIndexingService,
    private readonly adultService: AdultContentService,
    private readonly discoveryService: ContentDiscoveryService,
    private readonly personService: PersonCatalogService,
  ) {}

  @Get('search')
  async search(@Query() dto: SearchContentsDto) {
    const page = dto.page ? parseInt(dto.page, 10) : 1;
    return this.discoveryService.searchContents(dto.q, dto.type, page);
  }

  @Get('discover')
  async discover(@Query() dto: DiscoverContentsDto) {
    const type = dto.type ?? 'movie';
    const page = dto.page ? parseInt(dto.page, 10) : 1;
    const year = dto.year ? parseInt(dto.year, 10) : undefined;

    return this.discoveryService.discoverContents(type, {
      genres: dto.genres,
      providers: dto.providers,
      year,
      sort: dto.sort,
      page,
    });
  }

  @Get('person/:personId')
  async getPersonDetail(@Param('personId', ParseIntPipe) personId: number) {
    return this.personService.getPersonDetail(personId);
  }

  @Get('person/:personId/credits')
  async getPersonCredits(@Param('personId', ParseIntPipe) personId: number) {
    return this.personService.getPersonCredits(personId);
  }

  @Get('sitemap')
  async getSitemapContents() {
    return this.indexingService.getSitemapContents();
  }

  @Get('sitemap/google/:cohort')
  async getGoogleSitemapContents(@Param('cohort') cohort: string) {
    if (!isGoogleSitemapCohort(cohort)) {
      throw new BadRequestException(
        '지원하지 않는 Google sitemap cohort입니다.',
      );
    }

    return this.indexingService.getGoogleSitemapContents(cohort);
  }

  @Get('providers/:providerId/:type')
  async getProviderContents(
    @Param('providerId') providerId: string,
    @Param('type') type: string,
  ) {
    const provider = OTT_HUB_PROVIDERS.find(({ id }) => id === providerId);
    if (!provider || (type !== 'movie' && type !== 'tv')) {
      throw new BadRequestException('지원하지 않는 OTT 또는 type입니다.');
    }
    return this.indexingService.getProviderContents(
      provider.tmdbProviderId,
      type,
    );
  }

  @Patch('adult')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  async toggleAdult(@Body() dto: ToggleAdultDto) {
    return this.adultService.toggleAdult(
      dto.tmdbId,
      dto.contentType,
      dto.adult,
    );
  }

  @Get('adult-list')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  async getAdultContents(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const p = Math.max(1, parseInt(page ?? '1', 10) || 1);
    const l = Math.max(1, Math.min(parseInt(limit ?? '20', 10) || 20, 100));
    return this.adultService.getAdultContents(p, l);
  }

  @Post('adult/block-person/:personId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  async blockPersonContents(@Param('personId', ParseIntPipe) personId: number) {
    return this.adultService.blockPersonContents(personId);
  }

  @Get(':type/:tmdbId')
  async getDetail(
    @Param('type') type: string,
    @Param('tmdbId', ParseIntPipe) tmdbId: number,
  ) {
    return this.catalogService.getContentDetail(
      tmdbId,
      this.parseContentType(type),
    );
  }

  /** 화면을 띄운 브라우저가 오래된 작품의 갱신을 요청한다. 갱신은 응답 뒤에 이어진다. */
  @Post(':type/:tmdbId/refresh')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async refreshDetail(
    @Param('type') type: string,
    @Param('tmdbId', ParseIntPipe) tmdbId: number,
  ): Promise<void> {
    await this.catalogService.refreshStaleDetail(
      tmdbId,
      this.parseContentType(type),
    );
  }

  private parseContentType(type: string): 'movie' | 'tv' {
    if (type !== 'movie' && type !== 'tv') {
      throw new BadRequestException('type은 "movie" 또는 "tv"만 허용됩니다.');
    }
    return type;
  }
}
