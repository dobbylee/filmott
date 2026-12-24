import type { ConfigService } from '@nestjs/config';
import { CacheMetrics } from '../monitoring/cache-metrics';
import { MetricsRegistry } from '../monitoring/metrics-registry';
import { AnonymousChatQuotaService } from './anonymous-chat-quota.service';
import { ChatCacheMetrics } from './chat-cache-metrics';

describe('비로그인 채팅 상한 집계 크기 계측', () => {
  afterEach(() => jest.useRealTimers());

  it('IP별 집계 수는 새 IP에서만 늘고 날짜가 바뀐 뒤 첫 요청에서 비워져야 한다', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T10:00:00Z') });
    const registry = new MetricsRegistry();
    const quota = new AnonymousChatQuotaService({
      get: () => undefined,
    } as unknown as ConfigService);
    new ChatCacheMetrics(new CacheMetrics(registry), quota);
    const value = async () =>
      (await registry.registry.metrics())
        .split('\n')
        .find((line) =>
          line.startsWith('filmott_cache_entries{cache="anonymous_chat_ip"} '),
        )
        ?.split(' ')[1];

    expect(await value()).toBe('0');
    quota.consume('203.0.113.1');
    quota.consume('203.0.113.1');
    quota.consume('203.0.113.2');
    expect(await value()).toBe('2');

    // 자정이 지나도 다음 요청 전까지는 전날 집계가 메모리에 남아 있다.
    jest.setSystemTime(new Date('2026-12-24T15:00:00Z'));
    expect(await value()).toBe('2');
    quota.consume('203.0.113.3');
    expect(await value()).toBe('1');
  });
});
