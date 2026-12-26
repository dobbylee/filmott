import * as Sentry from '@sentry/nestjs';
import { Logger } from '@nestjs/common';
import type { ContentCatalogService } from '../contents/services/content-catalog.service';
import type { TmdbService } from '../integrations/tmdb/tmdb.service';
import type { ContentMetadataService } from './content-metadata.service';
import { KoreanTvDiscoveryService } from './korean-tv-discovery.service';

jest.mock('@sentry/nestjs', () => ({
  captureException: jest.fn(),
}));

describe('한국 TV 수집', () => {
  const mockTmdbService = { discoverByFilters: jest.fn() };
  const mockContentCatalogService = { findOrFetchByTmdbId: jest.fn() };
  const mockMetadataService = { cacheCollectedInBackground: jest.fn() };
  let service: KoreanTvDiscoveryService;

  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    service = new KoreanTvDiscoveryService(
      mockTmdbService as unknown as TmdbService,
      mockContentCatalogService as unknown as ContentCatalogService,
      mockMetadataService as unknown as ContentMetadataService,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it('Discover API를 2페이지 호출하고 contents를 캐싱해야 한다', async () => {
    const page1 = {
      results: [
        { id: 1001, name: 'Korean Drama 1' },
        { id: 1002, name: 'Korean Drama 2' },
      ],
    };
    const page2 = {
      results: [{ id: 1003, name: 'Korean Drama 3' }],
    };

    mockTmdbService.discoverByFilters
      .mockResolvedValueOnce(page1)
      .mockResolvedValueOnce(page2);

    mockContentCatalogService.findOrFetchByTmdbId
      .mockResolvedValueOnce({ id: 101 })
      .mockResolvedValueOnce({ id: 102 })
      .mockResolvedValueOnce({ id: 103 });

    await service.fetchKoreanTvDiscover();

    expect(mockTmdbService.discoverByFilters).toHaveBeenCalledTimes(2);
    expect(mockTmdbService.discoverByFilters).toHaveBeenCalledWith(
      'tv',
      expect.objectContaining({
        originCountry: 'KR',
        sort: 'first_air_date.desc',
        page: 1,
      }),
    );
    expect(mockTmdbService.discoverByFilters).toHaveBeenCalledWith(
      'tv',
      expect.objectContaining({
        page: 2,
      }),
    );

    expect(mockContentCatalogService.findOrFetchByTmdbId).toHaveBeenCalledTimes(
      3,
    );
    expect(mockContentCatalogService.findOrFetchByTmdbId).toHaveBeenCalledWith(
      1001,
      'tv',
    );
    expect(mockContentCatalogService.findOrFetchByTmdbId).toHaveBeenCalledWith(
      1002,
      'tv',
    );
    expect(mockContentCatalogService.findOrFetchByTmdbId).toHaveBeenCalledWith(
      1003,
      'tv',
    );
  });

  it('캐싱 성공한 contentId로 metadata 캐싱을 호출해야 한다', async () => {
    mockTmdbService.discoverByFilters
      .mockResolvedValueOnce({ results: [{ id: 2001 }] })
      .mockResolvedValueOnce({ results: [] });

    mockContentCatalogService.findOrFetchByTmdbId.mockResolvedValue({
      id: 201,
    });

    await service.fetchKoreanTvDiscover();

    expect(mockMetadataService.cacheCollectedInBackground).toHaveBeenCalledWith(
      [201],
    );
  });

  it('contents 캐싱 실패 시에도 에러를 throw하지 않아야 한다', async () => {
    mockTmdbService.discoverByFilters
      .mockResolvedValueOnce({
        results: [{ id: 3001 }, { id: 3002 }],
      })
      .mockResolvedValueOnce({ results: [] });

    mockContentCatalogService.findOrFetchByTmdbId
      .mockRejectedValueOnce(new Error('TMDB error'))
      .mockResolvedValueOnce({ id: 301 });

    await expect(service.fetchKoreanTvDiscover()).resolves.not.toThrow();

    expect(mockMetadataService.cacheCollectedInBackground).toHaveBeenCalledWith(
      [301],
    );
  });

  it('Discover API 실패 시 에러 로깅만 하고 throw하지 않아야 한다', async () => {
    mockTmdbService.discoverByFilters.mockRejectedValue(
      new Error('TMDB Discover error'),
    );

    await expect(service.fetchKoreanTvDiscover()).resolves.not.toThrow();

    expect(
      mockMetadataService.cacheCollectedInBackground,
    ).not.toHaveBeenCalled();
  });

  it('Discover API 실패 시 Sentry.captureException을 호출해야 한다', async () => {
    const error = new Error('TMDB Discover error');
    mockTmdbService.discoverByFilters.mockRejectedValue(error);

    await service.fetchKoreanTvDiscover();

    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.objectContaining({
        service: 'TMDB',
        message: 'TMDB Discover error',
      }),
    );
  });

  it('수집 결과가 0건이면 넘길 작품이 없어야 한다', async () => {
    mockTmdbService.discoverByFilters
      .mockResolvedValueOnce({ results: [] })
      .mockResolvedValueOnce({ results: [] });

    await service.fetchKoreanTvDiscover();

    expect(
      mockContentCatalogService.findOrFetchByTmdbId,
    ).not.toHaveBeenCalled();
    expect(mockMetadataService.cacheCollectedInBackground).toHaveBeenCalledWith(
      [],
    );
  });
});
