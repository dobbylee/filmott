import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { getClientIpKey } from '../common/client-ip-throttler.guard';
import { getKoreaDateString } from '../common/date.util';

const DEFAULT_DAILY_LIMIT = 200;
/** 한 방문자가 전체 상한을 혼자 소진해 다른 비로그인 방문자를 막지 못하게 한다. */
const DAILY_LIMIT_PER_IP = 30;

/**
 * 비로그인 채팅의 하루 전체 상한. IP별 제한을 여러 IP로 피해도 AI 비용이
 * 끝없이 늘지 않게 한다. 프로세스 메모리에 세므로 재시작하면 0부터 다시 센다.
 * 상한은 backend/.env.production의 CHAT_ANONYMOUS_DAILY_LIMIT로 바꾼다.
 */
@Injectable()
export class AnonymousChatQuotaService {
  private readonly logger = new Logger(AnonymousChatQuotaService.name);
  private readonly dailyLimit: number;
  private date = '';
  private used = 0;
  private readonly usedByIp = new Map<string, number>();

  constructor(configService: ConfigService) {
    const configured = configService
      .get<string>('CHAT_ANONYMOUS_DAILY_LIMIT')
      ?.trim();
    this.dailyLimit =
      configured && /^\d+$/.test(configured)
        ? Number(configured)
        : DEFAULT_DAILY_LIMIT;
  }

  /** 지표용. 날짜가 바뀐 뒤 첫 요청 전까지는 전날 IP도 남아 있다. */
  trackedIpCount(): number {
    return this.usedByIp.size;
  }

  consume(ip: string | undefined): void {
    const today = getKoreaDateString();
    if (this.date !== today) {
      this.date = today;
      this.used = 0;
      this.usedByIp.clear();
    }

    const ipKey = getClientIpKey(ip);
    const usedByIp = this.usedByIp.get(ipKey) ?? 0;
    if (this.used >= this.dailyLimit || usedByIp >= DAILY_LIMIT_PER_IP) {
      throw new HttpException(
        '오늘의 비로그인 이용 한도가 모두 사용되었습니다. 로그인하면 계속 이용할 수 있습니다.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    this.used += 1;
    this.usedByIp.set(ipKey, usedByIp + 1);
    if (this.used === this.dailyLimit) {
      this.logger.warn(`비로그인 채팅 하루 상한 도달 (${this.dailyLimit}건)`);
    }
  }
}
