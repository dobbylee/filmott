import { Logger } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { CACHE_NAMES, CacheMetrics } from './cache-metrics';
import { METRIC_LABEL_VALUE_PATTERN } from './metric-labels';
import { MetricsRegistry } from './metrics-registry';

const samples = async (registry: MetricsRegistry) =>
  (await registry.registry.metrics())
    .split('\n')
    .filter((line) => line && !line.startsWith('#'));

describe('cache 크기 계측', () => {
  afterEach(() => jest.restoreAllMocks());

  it('cache label 값은 수집기가 통과시키는 소문자·숫자·밑줄 32자 이하여야 한다', () => {
    expect(CACHE_NAMES.length).toBeGreaterThan(0);
    expect(new Set(CACHE_NAMES).size).toBe(CACHE_NAMES.length);
    expect(
      CACHE_NAMES.filter((name) => !METRIC_LABEL_VALUE_PATTERN.test(name)),
    ).toEqual([]);
    // 형식 검사 자체가 잘못된 값을 거르는지 경계 양쪽으로 확인한다.
    expect(METRIC_LABEL_VALUE_PATTERN.test('a'.repeat(32))).toBe(true);
    for (const invalid of [
      'a'.repeat(33),
      'Person',
      'person-detail',
      'a.b',
      '인물',
      '',
    ])
      expect(METRIC_LABEL_VALUE_PATTERN.test(invalid)).toBe(false);
  });

  it('scrape마다 등록된 자료구조의 현재 값을 읽고 byte 예산이 있는 cache만 byte를 내야 한다', async () => {
    const registry = new MetricsRegistry();
    const metrics = new CacheMetrics(registry);
    const related = new Map<string, number>();
    let personBytes = 0;
    const person = new Map<number, string>();
    metrics.register('related_content', { entries: () => related.size });
    metrics.register('person_detail', {
      entries: () => person.size,
      bytes: () => personBytes,
    });

    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="related_content"} 0',
      'filmott_cache_entries{cache="person_detail"} 0',
      'filmott_cache_bytes{cache="person_detail"} 0',
    ]);

    related.set('movie:1', 1).set('movie:2', 2);
    person.set(1, 'a');
    personBytes = 7;
    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="related_content"} 2',
      'filmott_cache_entries{cache="person_detail"} 1',
      'filmott_cache_bytes{cache="person_detail"} 7',
    ]);

    related.delete('movie:1');
    person.clear();
    personBytes = 0;
    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="related_content"} 1',
      'filmott_cache_entries{cache="person_detail"} 0',
      'filmott_cache_bytes{cache="person_detail"} 0',
    ]);
  });

  it('읽기에 실패하거나 값이 숫자가 아니면 그 series만 빼고 0으로 내지 않아야 한다', async () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const registry = new MetricsRegistry();
    const metrics = new CacheMetrics(registry);
    let broken = true;
    metrics.register('person_detail', {
      entries: () => {
        if (broken) throw new Error('사용자 입력 movie:123');
        return 3;
      },
      bytes: () => Number.NaN,
    });
    metrics.register('related_content', { entries: () => 4 });

    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="related_content"} 4',
    ]);
    // 오류 원문은 남기지 않는다.
    expect(warn.mock.calls.flat().join('\n')).not.toContain('movie:123');

    broken = false;
    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="person_detail"} 3',
      'filmott_cache_entries{cache="related_content"} 4',
    ]);
  });

  it('같은 cache를 두 번 등록하면 처음 것을 유지하고 앱 시작을 막지 않아야 한다', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const registry = new MetricsRegistry();
    const metrics = new CacheMetrics(registry);
    metrics.register('related_content', { entries: () => 1 });
    expect(() =>
      metrics.register('related_content', { entries: () => 2 }),
    ).not.toThrow();
    expect(await samples(registry)).toEqual([
      'filmott_cache_entries{cache="related_content"} 1',
    ]);
  });

  it('기본 throttler 저장소의 키 수를 공개 getter로 세야 한다', async () => {
    const storage = new ThrottlerStorageService();
    const registry = new MetricsRegistry();
    new CacheMetrics(registry, storage);
    try {
      expect(await samples(registry)).toEqual([
        'filmott_cache_entries{cache="throttler"} 0',
      ]);
      await storage.increment('a', 60_000, 10, 0, 'default');
      await storage.increment('a', 60_000, 10, 0, 'default');
      await storage.increment('b', 60_000, 10, 0, 'default');
      expect(await samples(registry)).toEqual([
        'filmott_cache_entries{cache="throttler"} 2',
      ]);
      expect(storage.storage.size).toBe(2);
    } finally {
      storage.onApplicationShutdown();
    }
  });

  it('셀 수 없는 throttler 저장소나 저장소가 없으면 throttler series를 만들지 않아야 한다', async () => {
    for (const storage of [undefined, { increment: jest.fn() }]) {
      const registry = new MetricsRegistry();
      new CacheMetrics(registry, storage);
      expect(await samples(registry)).toEqual([]);
    }
  });
});
