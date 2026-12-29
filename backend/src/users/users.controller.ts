import {
  Controller,
  Post,
  Patch,
  Delete,
  Get,
  Body,
  Param,
  Query,
  ParseIntPipe,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  HttpCode,
  HttpStatus,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { UsersService } from './users.service';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateOttsDto } from './dto/update-otts.dto';
import { AdminGetUsersDto } from './dto/admin-get-users.dto';
import { AdminUpdateStatusDto } from './dto/admin-update-status.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { JwtPayload } from '../auth/decorators/current-user.decorator';
import { UserRole } from './enums/user-role.enum';

@Controller('users')
export class UsersController {
  constructor(private readonly usersService: UsersService) {}

  // 인증 없이 호출할 수 있어 요청 제한을 더 조인다.
  @Get('check-nickname/:nickname')
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { ttl: 60000, limit: 5 } })
  async checkNickname(@Param('nickname') nickname: string) {
    const available = await this.usersService.isNicknameAvailable(nickname);
    return { available };
  }

  @UseGuards(JwtAuthGuard)
  @Get('me')
  async getProfile(@CurrentUser() user: JwtPayload) {
    const profile = await this.usersService.findById(user.id);
    if (!profile) {
      throw new NotFoundException('사용자를 찾을 수 없습니다.');
    }
    return profile;
  }

  // frontend는 401을 세션 만료로 보고 갱신을 시도하므로, 틀린 비밀번호는 400으로 답한다.
  @UseGuards(JwtAuthGuard)
  @Post('me/verify-password')
  @HttpCode(HttpStatus.OK)
  async verifyPassword(
    @CurrentUser() user: JwtPayload,
    @Body('password') password: string,
  ) {
    if (!password) {
      throw new BadRequestException('비밀번호를 입력해주세요.');
    }
    const valid = await this.usersService.verifyPassword(user.id, password);
    if (!valid) {
      throw new BadRequestException('현재 비밀번호가 올바르지 않습니다.');
    }
    return { verified: true };
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  update(
    @CurrentUser() user: JwtPayload,
    @Body() updateUserDto: UpdateUserDto,
  ) {
    return this.usersService.update(user.id, updateUserDto);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me/otts')
  async updateOtts(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateOttsDto,
  ) {
    return this.usersService.updateSubscribedOtts(user.id, dto.otts);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('me')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deactivate(@CurrentUser() user: JwtPayload) {
    await this.usersService.deactivate(user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post('me/profile-image')
  @UseInterceptors(
    FileInterceptor('image', { limits: { fileSize: 5 * 1024 * 1024 } }),
  )
  async uploadProfileImage(
    @CurrentUser() user: JwtPayload,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('이미지 파일을 선택해주세요.');
    }
    return this.usersService.updateProfileImage(user.id, file);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('me/profile-image')
  async deleteProfileImage(@CurrentUser() user: JwtPayload) {
    return this.usersService.removeProfileImage(user.id);
  }

  @Get('admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  async getAdminUsers(@Query() dto: AdminGetUsersDto) {
    return this.usersService.findAllForAdmin(dto);
  }

  @Patch('admin/:id/status')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  async updateUserStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: AdminUpdateStatusDto,
  ) {
    return this.usersService.updateStatusByAdmin(id, dto.status);
  }

  // :id 와일드카드이므로 고정 경로(me, admin, check-nickname) 아래에 둔다.
  @Get(':id/profile')
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { ttl: 60000, limit: 60 } })
  async getPublicProfile(@Param('id', ParseIntPipe) id: number) {
    return this.usersService.getPublicProfile(id);
  }
}
