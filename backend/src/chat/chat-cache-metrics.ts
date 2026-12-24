import { Injectable } from '@nestjs/common';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { AnonymousChatQuotaService } from './anonymous-chat-quota.service';

/** chat 모듈이 소유한 메모리 집계의 크기를 scrape 시점에 읽게 등록한다. */
@Injectable()
export class ChatCacheMetrics {
  constructor(
    cacheMetrics: CacheMetrics,
    anonymousQuota: AnonymousChatQuotaService,
  ) {
    cacheMetrics.register('anonymous_chat_ip', {
      entries: () => anonymousQuota.trackedIpCount(),
    });
  }
}
