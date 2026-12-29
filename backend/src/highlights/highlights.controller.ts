import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { UserRole } from '../users/enums/user-role.enum';
import { HighlightsQueryService } from './services/highlights-query.service';
import { HighlightsSyncService } from './services/highlights-sync.service';

const MANUAL_REFRESH_WAIT_MS = 20_000;

@Controller('highlights')
export class HighlightsController {
  constructor(
    private readonly queryService: HighlightsQueryService,
    private readonly syncService: HighlightsSyncService,
  ) {}

  @Get()
  getHighlights() {
    return this.queryService.getHighlights();
  }

  /** 외부 API를 13회 안팎 호출한다. */
  @Post('refresh')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  refresh() {
    return this.syncService.refreshWithin(MANUAL_REFRESH_WAIT_MS);
  }
}
