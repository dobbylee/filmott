import { ModulesContainer } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { ContentCatalogService } from '../src/contents/services/content-catalog.service';
import { ContentIndexingService } from '../src/contents/services/content-indexing.service';
import { AdultContentService } from '../src/contents/services/adult-content.service';
import { ContentDiscoveryService } from '../src/contents/services/content-discovery.service';
import { PersonCatalogService } from '../src/contents/services/person-catalog.service';
import { RelatedContentService } from '../src/recommendation/related-content.service';
import { RankingsQueryService } from '../src/rankings/services/rankings-query.service';
import { RankingsManagementService } from '../src/rankings/services/rankings-management.service';
import { ChatService } from '../src/chat/chat.service';
import { IntentAnalyzerService } from '../src/chat/intent-analyzer';
import { ChatMetrics } from '../src/chat/chat-metrics';
import { MetricsRegistry } from '../src/monitoring/metrics-registry';
import { CacheMetrics } from '../src/monitoring/cache-metrics';
import { BackgroundTaskMetrics } from '../src/monitoring/background-task-metrics';
import { HttpResponseMetrics } from '../src/monitoring/http-response-metrics';
import { ContentsCacheMetrics } from '../src/contents/contents-cache-metrics';
import { RecommendationCacheMetrics } from '../src/recommendation/recommendation-cache-metrics';
import { HighlightsQueryService } from '../src/highlights/services/highlights-query.service';
import { HighlightsSyncService } from '../src/highlights/services/highlights-sync.service';
import { ChatCacheMetrics } from '../src/chat/chat-cache-metrics';
import { INTEGRATION_ENTITIES } from './integration/helpers/database';
import { createContractApp } from './contracts/contract-app';
import {
  assertProviderOwnership,
  assertEntityOwnership,
} from './architecture/runtime-ownership';

describe('최종 앱의 업무 provider·entity 소유권', () => {
  let harness: Awaited<ReturnType<typeof createContractApp>>;
  beforeAll(async () => {
    harness = await createContractApp();
  });
  afterAll(async () => {
    try {
      expect(harness.unexpected).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('기존 singleton 검사 외 콘텐츠·조회·대화 소유자도 단일 instance여야 한다', () => {
    const tokens = [
      ContentCatalogService,
      ContentIndexingService,
      AdultContentService,
      ContentDiscoveryService,
      PersonCatalogService,
      RelatedContentService,
      RankingsQueryService,
      RankingsManagementService,
      HighlightsQueryService,
      HighlightsSyncService,
      ChatService,
      IntentAnalyzerService,
      // 지표가 내부 endpoint와 같은 registry에 모이려면 하나씩만 있어야 한다.
      MetricsRegistry,
      ChatMetrics,
      // 등록이 두 번 일어나면 처음 것만 남으므로 cache 지표 provider도 하나씩이어야 한다.
      CacheMetrics,
      ContentsCacheMetrics,
      RecommendationCacheMetrics,
      ChatCacheMetrics,
      BackgroundTaskMetrics,
      // 둘이면 HTTP server에 listener가 두 번 걸려 응답을 두 번 센다.
      HttpResponseMetrics,
    ];
    const registrations = [
      ...harness.app.get(ModulesContainer).values(),
    ].flatMap((module) => [...module.providers.values()]);
    const expected = tokens.map((token) => ({
      token,
      instance: harness.app.get(token),
    }));
    expect(() =>
      assertProviderOwnership(registrations, expected),
    ).not.toThrow();
  });

  it('background 작업 소유자는 선택 주입이 비지 않고 앱의 단일 계측 provider를 받아야 한다', () => {
    // 선택 주입은 모듈 import가 빠지면 조용히 undefined가 되므로 실제 앱에서 확인한다.
    const metrics = harness.app.get(BackgroundTaskMetrics);
    // 소유자를 나열하지 않고, backgroundTasks 필드를 가진 provider instance를 모두 모은다.
    const owners = new Map<string, unknown>();
    for (const module of harness.app.get(ModulesContainer).values()) {
      for (const wrapper of module.providers.values()) {
        const instance: unknown = wrapper.instance;
        if (
          typeof instance === 'object' &&
          instance !== null &&
          'backgroundTasks' in instance
        ) {
          owners.set(
            `${module.metatype.name}/${String(wrapper.name)}`,
            instance.backgroundTasks,
          );
        }
      }
    }
    // 수집이 비면 검사가 아무것도 확인하지 않으므로 현재 소유자 수 이상이어야 한다.
    expect(owners.size).toBeGreaterThanOrEqual(7);
    expect(
      [...owners]
        .filter(([, injected]) => injected !== metrics)
        .map(([owner]) => owner),
    ).toEqual([]);
  });

  it('실제 DB metadata는 application entity 집합과 같은 class를 테이블별로 한 번만 사용해야 한다', () => {
    const metadata = harness.app.get(DataSource).entityMetadatas;
    expect(() =>
      assertEntityOwnership(metadata, INTEGRATION_ENTITIES),
    ).not.toThrow();
  });
});
