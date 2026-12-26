import { inspect } from 'node:util';
import { Test, TestingModule } from '@nestjs/testing';
import { HttpService } from '@nestjs/axios';
import { of, throwError } from 'rxjs';
import { TmdbNotFoundError, TmdbService } from './tmdb.service';
import { AxiosError, AxiosResponse, AxiosHeaders } from 'axios';
import { Logger } from '@nestjs/common';
import {
  ExternalApiUnavailableException,
  SanitizedExternalApiError,
  summarizeExternalApiError,
} from '../../common/external-api-error.util';

describe('TmdbService', () => {
  let service: TmdbService;
  let httpService: HttpService;

  const mockHttpService = {
    get: jest.fn(),
  };

  const makeAxiosResponse = <T>(data: T): AxiosResponse<T> => ({
    data,
    status: 200,
    statusText: 'OK',
    headers: {},
    config: { headers: new AxiosHeaders() },
  });

  const makeTimeoutError = () =>
    new AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED', {
      headers: new AxiosHeaders(),
    });

  const makeConnectionResetError = () =>
    new AxiosError('read ECONNRESET', 'ECONNRESET', {
      headers: new AxiosHeaders(),
    });

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TmdbService,
        { provide: HttpService, useValue: mockHttpService },
      ],
    }).compile();

    service = module.get<TmdbService>(TmdbService);
    httpService = module.get<HttpService>(HttpService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('searchMulti', () => {
    it('결과를 movie, tv, person으로 필터링해야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 4,
        results: [
          { id: 1, media_type: 'movie', title: 'Movie 1' },
          { id: 2, media_type: 'tv', name: 'TV Show 1' },
          { id: 3, media_type: 'person', name: 'Person 1' },
          { id: 4, media_type: 'collection', name: 'Collection 1' },
        ],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.searchMulti('test');

      expect(result.results).toHaveLength(3);
      expect(
        result.results.every(
          (r) =>
            r.media_type === 'movie' ||
            r.media_type === 'tv' ||
            r.media_type === 'person',
        ),
      ).toBe(true);
      expect(mockHttpService.get).toHaveBeenCalledWith('/search/multi', {
        params: { query: 'test', page: 1, language: 'ko-KR', region: 'KR' },
      });
    });
  });

  describe('searchByType', () => {
    it('Axios 검색 요청에 AbortSignal을 전달해야 한다', async () => {
      const controller = new AbortController();
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.searchByType('test', 'movie', 1, controller.signal);

      expect(mockHttpService.get).toHaveBeenCalledWith(
        '/search/movie',
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it('결과에 media_type을 주입해야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 1,
        results: [{ id: 1, title: 'Movie 1' }],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.searchByType('test', 'movie');

      expect(result.results[0].media_type).toBe('movie');
      expect(mockHttpService.get).toHaveBeenCalledWith('/search/movie', {
        params: {
          query: 'test',
          page: 1,
          language: 'ko-KR',
          region: 'KR',
          include_adult: false,
        },
      });
    });
  });

  describe('getDetails', () => {
    it('Axios 상세 요청에 AbortSignal을 전달해야 한다', async () => {
      const controller = new AbortController();
      const mockData = {
        id: 123,
        title: 'Test Movie',
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.getDetails(123, 'movie', controller.signal);

      expect(mockHttpService.get).toHaveBeenCalledWith(
        '/movie/123',
        expect.objectContaining({ signal: controller.signal }),
      );
    });

    it('크레딧과 시청 제공자를 포함한 영화 상세 정보를 가져와야 한다', async () => {
      const mockData = {
        id: 123,
        title: 'Test Movie',
        credits: { cast: [] },
        'watch/providers': { results: {} },
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.getDetails(123, 'movie');

      expect(result.id).toBe(123);
      expect(mockHttpService.get).toHaveBeenCalledWith('/movie/123', {
        params: {
          language: 'ko-KR',
          append_to_response: 'credits,watch/providers',
        },
      });
    });
  });

  describe('getPopular', () => {
    it('인기 콘텐츠를 가져와야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.getPopular('tv', 2);

      expect(mockHttpService.get).toHaveBeenCalledWith('/tv/popular', {
        params: {
          page: 2,
          language: 'ko-KR',
          region: 'KR',
          include_adult: false,
        },
      });
    });
  });

  describe('getNowPlaying', () => {
    it('현재 상영 중인 영화를 가져와야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.getNowPlaying();

      expect(mockHttpService.get).toHaveBeenCalledWith('/movie/now_playing', {
        params: {
          page: 1,
          language: 'ko-KR',
          region: 'KR',
          include_adult: false,
        },
      });
    });
  });

  describe('getWatchProviders', () => {
    it('KR 제공자가 있을 때 반환해야 한다', async () => {
      const krProviders = {
        flatrate: [
          { provider_id: 8, provider_name: 'Netflix', logo_path: '/logo.jpg' },
        ],
      };
      const mockData = { results: { KR: krProviders } };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.getWatchProviders(123, 'movie');

      expect(result).toEqual(krProviders);
    });

    it('KR 제공자가 없을 때 null을 반환해야 한다', async () => {
      const mockData = { results: {} };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.getWatchProviders(123, 'movie');

      expect(result).toBeNull();
    });
  });

  describe('getPerson', () => {
    const credits = { cast: [{ id: 1396, media_type: 'tv' }], crew: [] };

    it('ko-KR 언어로 인물 상세와 출연작을 한 번에 가져와야 한다', async () => {
      const mockData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockHttpService.get.mockReturnValue(
        of(makeAxiosResponse({ ...mockData, combined_credits: credits })),
      );

      const result = await service.getPerson(17419);

      expect(result).toEqual({ detail: mockData, credits });
      expect(mockHttpService.get).toHaveBeenCalledWith('/person/17419', {
        params: {
          language: 'ko-KR',
          append_to_response: 'combined_credits',
        },
      });
    });

    it('타임아웃이면 한 번 재시도 후 성공해야 한다', async () => {
      const mockData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockHttpService.get
        .mockReturnValueOnce(throwError(() => makeTimeoutError()))
        .mockReturnValueOnce(
          of(makeAxiosResponse({ ...mockData, combined_credits: credits })),
        );

      const result = await service.getPerson(17419);

      expect(result).toEqual({ detail: mockData, credits });
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });

    it('타임아웃이 반복되면 504를 던져야 한다', async () => {
      mockHttpService.get.mockReturnValue(throwError(() => makeTimeoutError()));

      await expect(service.getPerson(17419)).rejects.toMatchObject({
        status: 504,
      });
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });

    it('연결 재설정이면 한 번 재시도 후 성공해야 한다', async () => {
      const mockData = {
        id: 17419,
        name: 'Bryan Cranston',
        profile_path: '/profile.jpg',
        biography: 'An actor.',
        birthday: '1956-03-07',
        place_of_birth: 'Hollywood, California, USA',
        known_for_department: 'Acting',
      };
      mockHttpService.get
        .mockReturnValueOnce(throwError(() => makeConnectionResetError()))
        .mockReturnValueOnce(
          of(makeAxiosResponse({ ...mockData, combined_credits: credits })),
        );

      const result = await service.getPerson(17419);

      expect(result).toEqual({ detail: mockData, credits });
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });

    it('연결 재설정이 반복되면 502를 던져야 한다', async () => {
      mockHttpService.get.mockReturnValue(
        throwError(() => makeConnectionResetError()),
      );

      await expect(service.getPerson(17419)).rejects.toMatchObject({
        status: 502,
      });
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });

    it('응답에 출연작이 빠지면 출연작만 따로 받아야 한다', async () => {
      const detail = { id: 17419, name: 'Bryan Cranston' };
      mockHttpService.get
        .mockReturnValueOnce(of(makeAxiosResponse(detail)))
        .mockReturnValueOnce(of(makeAxiosResponse(credits)));

      expect(await service.getPerson(17419)).toEqual({ detail, credits });
      expect(mockHttpService.get).toHaveBeenLastCalledWith(
        '/person/17419/combined_credits',
        { params: { language: 'ko-KR' } },
      );
    });
  });

  describe('getPersonCredits', () => {
    it('ko-KR 언어로 인물 통합 출연작을 가져와야 한다', async () => {
      const mockData = {
        cast: [
          {
            id: 1396,
            media_type: 'tv',
            name: 'Breaking Bad',
            character: 'Walter White',
          },
        ],
        crew: [
          {
            id: 100,
            media_type: 'movie',
            title: 'Some Movie',
            job: 'Director',
          },
        ],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      const result = await service.getPersonCredits(17419);

      expect(result).toEqual(mockData);
      expect(mockHttpService.get).toHaveBeenCalledWith(
        '/person/17419/combined_credits',
        { params: { language: 'ko-KR' } },
      );
    });

    it('크레딧 호출도 타임아웃이면 한 번 재시도해야 한다', async () => {
      const mockData = {
        cast: [
          {
            id: 1396,
            media_type: 'tv',
            name: 'Breaking Bad',
            character: 'Walter White',
          },
        ],
        crew: [],
      };
      mockHttpService.get
        .mockReturnValueOnce(throwError(() => makeTimeoutError()))
        .mockReturnValueOnce(of(makeAxiosResponse(mockData)));

      const result = await service.getPersonCredits(17419);

      expect(result).toEqual(mockData);
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });

    it('크레딧 호출도 연결 재설정이면 한 번 재시도해야 한다', async () => {
      const mockData = {
        cast: [
          {
            id: 1396,
            media_type: 'tv',
            name: 'Breaking Bad',
            character: 'Walter White',
          },
        ],
        crew: [],
      };
      mockHttpService.get
        .mockReturnValueOnce(throwError(() => makeConnectionResetError()))
        .mockReturnValueOnce(of(makeAxiosResponse(mockData)));

      const result = await service.getPersonCredits(17419);

      expect(result).toEqual(mockData);
      expect(mockHttpService.get).toHaveBeenCalledTimes(2);
    });
  });

  describe('discoverByFilters', () => {
    it('영화에 대해 필터 파라미터를 올바르게 전달해야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.discoverByFilters('movie', {
        genres: '28,12',
        watchProviders: '8',
        year: 2024,
        page: 2,
      });

      expect(mockHttpService.get).toHaveBeenCalledWith('/discover/movie', {
        params: {
          language: 'ko-KR',
          watch_region: 'KR',
          page: 2,
          sort_by: 'popularity.desc',
          with_genres: '28,12',
          with_watch_providers: '8',
          with_watch_monetization_types: 'flatrate|rent|buy|free|ads',
          primary_release_year: 2024,
          include_adult: false,
        },
      });
    });

    it('TV 타입에 대해 first_air_date_year를 사용해야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.discoverByFilters('tv', { year: 2024 });

      expect(mockHttpService.get).toHaveBeenCalledWith('/discover/tv', {
        params: expect.objectContaining({
          first_air_date_year: 2024,
          include_adult: false,
        }),
      });
    });

    it('originCountry가 with_origin_country 파라미터로 전달되어야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.discoverByFilters('tv', { originCountry: 'KR' });

      expect(mockHttpService.get).toHaveBeenCalledWith('/discover/tv', {
        params: expect.objectContaining({
          with_origin_country: 'KR',
        }),
      });
    });

    it('TV 타입에서 airDateGte/Lte가 first_air_date 파라미터로 전달되어야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.discoverByFilters('tv', {
        airDateGte: '2025-10-01',
        airDateLte: '2026-04-01',
      });

      expect(mockHttpService.get).toHaveBeenCalledWith('/discover/tv', {
        params: expect.objectContaining({
          'first_air_date.gte': '2025-10-01',
          'first_air_date.lte': '2026-04-01',
        }),
      });
    });

    it('영화 타입에서 airDateGte/Lte가 release_date 파라미터로 전달되어야 한다', async () => {
      const mockData = {
        page: 1,
        total_pages: 1,
        total_results: 0,
        results: [],
      };
      mockHttpService.get.mockReturnValue(of(makeAxiosResponse(mockData)));

      await service.discoverByFilters('movie', {
        airDateGte: '2025-01-01',
        airDateLte: '2025-12-31',
      });

      expect(mockHttpService.get).toHaveBeenCalledWith('/discover/movie', {
        params: expect.objectContaining({
          'release_date.gte': '2025-01-01',
          'release_date.lte': '2025-12-31',
        }),
      });
    });
  });

  describe('요청 실패 처리', () => {
    const SECRET = 'tmdb-secret-key';
    // 실제 AxiosError처럼 API 키가 든 요청 설정을 함께 담는다.
    const makeError = (code: string, status?: number) => {
      const config = {
        url: '/movie/123',
        params: { query: '사용자 검색어' },
        headers: new AxiosHeaders({ Authorization: `Bearer ${SECRET}` }),
      };
      return new AxiosError(
        status
          ? `Request failed with status code ${status}`
          : `connect ${code}`,
        code,
        config,
        undefined,
        status
          ? {
              status,
              statusText: '',
              headers: {},
              config,
              data: {},
            }
          : undefined,
      );
    };
    const failWith = (code: string, status?: number) =>
      mockHttpService.get.mockReturnValue(
        throwError(() => makeError(code, status)),
      );
    let warn: jest.SpyInstance;

    beforeEach(() => {
      mockHttpService.get.mockReset();
      warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it.each([
      ['연결 시간 초과', 'ETIMEDOUT', undefined, 504, 2],
      ['요청 시간 초과', 'ECONNABORTED', undefined, 504, 2],
      ['경로 없음', 'ENETUNREACH', undefined, 502, 2],
      ['DNS 일시 실패', 'EAI_AGAIN', undefined, 502, 2],
      ['본문 도중 끊김', 'ECONNRESET', 200, 502, 2],
      ['TMDB 500', 'ERR_BAD_RESPONSE', 500, 502, 2],
      ['TMDB 503', 'ERR_BAD_RESPONSE', 503, 502, 2],
      ['요청 제한 429', 'ERR_BAD_REQUEST', 429, 502, 1],
    ])(
      '%s는 %s(%s) → HTTP %i로 바꾸고 %i번 호출해야 한다',
      async (_name, code, status, expected, calls) => {
        failWith(code, status);

        const error: unknown = await service
          .getDetails(123, 'movie')
          .catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(ExternalApiUnavailableException);
        const unavailable = error as ExternalApiUnavailableException;
        expect(unavailable.getStatus()).toBe(expected);
        // 랭킹 동기화처럼 원인을 따로 보고하는 호출자가 쓰고, 응답 본문에는 나가지 않는다.
        expect(summarizeExternalApiError('TMDB', error)).toMatchObject({
          endpointPath: '/movie/123',
          status,
          code,
        });
        expect(JSON.stringify(unavailable.getResponse())).not.toContain(code);
        expect(mockHttpService.get).toHaveBeenCalledTimes(calls);
      },
    );

    it('404는 재시도하지 않고 없는 항목으로 구분해야 한다', async () => {
      failWith('ERR_BAD_REQUEST', 404);

      await expect(service.getDetails(123, 'movie')).rejects.toBeInstanceOf(
        TmdbNotFoundError,
      );
      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    });

    it('키 오류처럼 우리 쪽 잘못은 일시 오류로 숨기지 않아야 한다', async () => {
      failWith('ERR_BAD_REQUEST', 401);

      const error: unknown = await service
        .getDetails(123, 'movie')
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(SanitizedExternalApiError);
      expect(error).not.toBeInstanceOf(TmdbNotFoundError);
      expect(error).toMatchObject({
        summary: { service: 'TMDB', endpointPath: '/movie/123', status: 401 },
      });
      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['ETIMEDOUT', undefined],
      ['ERR_BAD_RESPONSE', 500],
      ['ERR_BAD_REQUEST', 429],
      ['ERR_BAD_REQUEST', 404],
      ['ERR_BAD_REQUEST', 401],
    ])(
      '%s(%s) 오류와 로그에 API 키를 남기지 않아야 한다',
      async (code, status) => {
        failWith(code, status);

        const error: unknown = await service
          .searchByType('사용자 검색어', 'movie')
          .catch((reason: unknown) => reason);

        // Nest logger처럼 오류 객체를 끝까지 펼쳐 확인한다.
        const printed = inspect([error, warn.mock.calls], {
          depth: null,
          showHidden: true,
        });
        expect(error).toBeInstanceOf(Error);
        expect(printed).not.toContain(SECRET);
        expect(printed).not.toContain('사용자 검색어');
      },
    );

    it('요청한 쪽이 취소했으면 재시도하지 않고 중단으로 끝내야 한다', async () => {
      const controller = new AbortController();
      mockHttpService.get.mockImplementation(() => {
        controller.abort();
        return throwError(() => makeError('ERR_CANCELED'));
      });

      await expect(
        service.getDetails(123, 'movie', controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('재시도를 기다리는 동안 취소되면 다시 요청하지 않아야 한다', async () => {
      const controller = new AbortController();
      failWith('ETIMEDOUT');
      setTimeout(() => controller.abort(), 20);

      await expect(
        service.getDetails(123, 'movie', controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockHttpService.get).toHaveBeenCalledTimes(1);
    });
  });
});
