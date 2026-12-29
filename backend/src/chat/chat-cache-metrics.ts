import { Injectable } from '@nestjs/common';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { AnonymousChatQuotaService } from './anonymous-chat-quota.service';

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
