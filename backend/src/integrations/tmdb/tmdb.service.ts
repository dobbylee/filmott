import { Injectable, Logger } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { type AxiosError, AxiosRequestConfig, isAxiosError } from 'axios';
import { firstValueFrom } from 'rxjs';
import {
  ExternalApiUnavailableException,
  SanitizedExternalApiError,
  summarizeExternalApiError,
} from '../../common/external-api-error.util';
import {
  tmdbFailureOutcome,
  tmdbRequestKind,
  type TmdbRequestObserver,
} from './tmdb-request';

export interface TmdbSearchResult {
  page: number;
  total_pages: number;
  total_results: number;
  results: TmdbItem[];
}

export interface TmdbItem {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  poster_path?: string;
  backdrop_path?: string;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  vote_count?: number;
  adult?: boolean;
  genre_ids?: number[];
  genres?: { id: number; name: string }[];
  runtime?: number;
  number_of_episodes?: number;
  seasons?: { season_number: number; air_date?: string | null }[];
  episode_run_time?: number[];
  origin_country?: string[];
  original_language?: string;
  production_countries?: { iso_3166_1: string; name: string }[];
  credits?: {
    cast: TmdbCast[];
    crew?: TmdbCrew[];
  };
  ['watch/providers']?: {
    results?: {
      KR?: TmdbWatchProviderCountry;
    };
  };
}

export interface TmdbCast {
  id: number;
  name: string;
  character: string;
  profile_path?: string;
  order: number;
}

export interface TmdbCrew {
  id: number;
  name: string;
  job: string;
  department: string;
  profile_path?: string;
}

export interface TmdbWatchProviderCountry {
  link?: string;
  flatrate?: TmdbProvider[];
  rent?: TmdbProvider[];
  buy?: TmdbProvider[];
}

export interface TmdbProvider {
  provider_id: number;
  provider_name: string;
  logo_path: string;
}

export interface TmdbPersonDetail {
  id: number;
  name: string;
  profile_path: string | null;
  biography: string;
  birthday: string | null;
  place_of_birth: string | null;
  known_for_department: string;
}

export interface TmdbPersonCredit {
  id: number;
  media_type: string;
  title?: string;
  name?: string;
  poster_path: string | null;
  release_date?: string;
  first_air_date?: string;
  vote_average: number;
  character?: string;
  job?: string;
  episode_count?: number;
}

export interface TmdbPersonCreditsResult {
  cast: TmdbPersonCredit[];
  crew: TmdbPersonCredit[];
}

export interface TmdbPerson {
  detail: TmdbPersonDetail;
  credits: TmdbPersonCreditsResult;
}

const TMDB_RETRY_COUNT = 1;
const TMDB_RETRY_DELAY_MS = 250;

/** TMDB가 404로 답했다. 연결 실패나 일시 오류에는 쓰지 않는다. */
export class TmdbNotFoundError extends SanitizedExternalApiError {
  constructor(path: string) {
    super({
      service: 'TMDB',
      endpointPath: path,
      status: 404,
      message: 'TMDB에 없는 항목입니다.',
    });
    this.name = 'TmdbNotFoundError';
  }
}

function isTimeout(error: AxiosError): boolean {
  // ECONNABORTED: 요청 전체 제한 초과. ETIMEDOUT: 연결 단계 시간 초과.
  return error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

@Injectable()
export class TmdbService {
  private readonly logger = new Logger(TmdbService.name);

  private requestObserver?: TmdbRequestObserver;

  constructor(private readonly httpService: HttpService) {}

  /** 지표용. 실제로 보낸 HTTP 요청이 끝날 때마다 부른다. integrations는 계측 모듈에 의존하지 않는다. */
  observeRequests(observer: TmdbRequestObserver): void {
    this.requestObserver = observer;
  }

  /**
   * TMDB 요청의 유일한 통로. 응답을 끝까지 받지 못했거나 5xx면 한 번 다시 시도한다.
   * AxiosError에는 API 키가 든 요청 header가 있으므로 밖으로 던지지 않는다.
   * - 404: TmdbNotFoundError
   * - 일시 오류(연결 실패·본문 도중 끊김·429·5xx): ExternalApiUnavailableException(504 또는 502)
   * - 그 밖(401·400 등 설정이나 요청의 잘못): SanitizedExternalApiError. 500이 되어 Sentry에 남는다.
   */
  private async request<T>(
    path: string,
    config?: AxiosRequestConfig,
  ): Promise<T> {
    const signal = config?.signal as AbortSignal | undefined;
    const kind = tmdbRequestKind(path);

    for (let attempt = 0; ; attempt += 1) {
      // 이미 취소된 요청은 axios가 내보내지 않으므로 세지 않는다.
      const sent = !signal?.aborted;
      try {
        const { data } = await firstValueFrom(
          this.httpService.get<T>(path, config),
        );
        this.requestObserver?.(kind, 'succeeded');
        return data;
      } catch (error) {
        if (sent && isAxiosError(error)) {
          const outcome = tmdbFailureOutcome(error.response?.status);
          this.requestObserver?.(kind, outcome);
        }
        signal?.throwIfAborted();
        if (!isAxiosError(error)) throw error;

        const status = error.response?.status;
        if (status === 404) throw new TmdbNotFoundError(path);

        const summary = summarizeExternalApiError('TMDB', error, path);
        const reason = `${path} ${status ?? '응답 없음'} ${error.code ?? ''}`;
        // 본문을 받다가 끊기면 status가 200인 오류가 온다. 4xx만 다시 불러도 같은 결과다.
        const canRetry = status === undefined || status < 400 || status >= 500;
        if (canRetry && attempt < TMDB_RETRY_COUNT) {
          this.logger.warn(
            `TMDB 요청 실패, ${TMDB_RETRY_DELAY_MS}ms 후 재시도: ${reason}`,
          );
          await sleep(TMDB_RETRY_DELAY_MS);
          signal?.throwIfAborted();
          continue;
        }

        this.logger.warn(`TMDB 요청 실패: ${reason}`);
        if (isTimeout(error)) {
          throw new ExternalApiUnavailableException(
            'TMDB 응답 시간이 초과되었습니다.',
            504,
            summary,
          );
        }
        if (canRetry || status === 429) {
          throw new ExternalApiUnavailableException(
            'TMDB에 일시적으로 연결할 수 없습니다.',
            502,
            summary,
          );
        }
        throw new SanitizedExternalApiError(summary);
      }
    }
  }

  async searchMulti(query: string, page = 1): Promise<TmdbSearchResult> {
    const data = await this.request<TmdbSearchResult>('/search/multi', {
      params: { query, page, language: 'ko-KR', region: 'KR' },
    });
    // movie/tv/person 필터링 (기타 media_type 제외)
    data.results = data.results.filter(
      (item) =>
        item.media_type === 'movie' ||
        item.media_type === 'tv' ||
        item.media_type === 'person',
    );
    return data;
  }

  async searchByType(
    query: string,
    type: 'movie' | 'tv' | 'person',
    page = 1,
    signal?: AbortSignal,
  ): Promise<TmdbSearchResult> {
    const data = await this.request<TmdbSearchResult>(`/search/${type}`, {
      params: {
        query,
        page,
        language: 'ko-KR',
        region: 'KR',
        include_adult: false,
      },
      signal,
    });
    // media_type 주입 (search/{type}은 media_type을 반환하지 않음)
    data.results = data.results.map((item) => ({
      ...item,
      media_type: type,
    }));
    return data;
  }

  async getDetails(
    tmdbId: number,
    type: 'movie' | 'tv',
    signal?: AbortSignal,
  ): Promise<TmdbItem> {
    return this.request<TmdbItem>(`/${type}/${tmdbId}`, {
      params: {
        language: 'ko-KR',
        append_to_response: 'credits,watch/providers',
      },
      signal,
    });
  }

  async getPopular(type: 'movie' | 'tv', page = 1): Promise<TmdbSearchResult> {
    return this.request<TmdbSearchResult>(`/${type}/popular`, {
      params: { page, language: 'ko-KR', region: 'KR', include_adult: false },
    });
  }

  async getNowPlaying(page = 1): Promise<TmdbSearchResult> {
    return this.request<TmdbSearchResult>('/movie/now_playing', {
      params: { page, language: 'ko-KR', region: 'KR', include_adult: false },
    });
  }

  async getWatchProviders(
    tmdbId: number,
    type: 'movie' | 'tv',
  ): Promise<TmdbWatchProviderCountry | null> {
    const data = await this.request<{
      results?: { KR?: TmdbWatchProviderCountry };
    }>(`/${type}/${tmdbId}/watch/providers`);
    return data.results?.KR ?? null;
  }

  /** 인물 상세와 출연작을 요청 한 번으로 받는다. */
  async getPerson(personId: number): Promise<TmdbPerson> {
    const { combined_credits: credits, ...detail } = await this.request<
      TmdbPersonDetail & { combined_credits?: TmdbPersonCreditsResult }
    >(`/person/${personId}`, {
      params: { language: 'ko-KR', append_to_response: 'combined_credits' },
    });
    return {
      detail,
      credits: credits ?? (await this.getPersonCredits(personId)),
    };
  }

  async getPersonCredits(personId: number): Promise<TmdbPersonCreditsResult> {
    return this.request<TmdbPersonCreditsResult>(
      `/person/${personId}/combined_credits`,
      {
        params: { language: 'ko-KR' },
      },
    );
  }

  async discoverByFilters(
    type: 'movie' | 'tv',
    options: {
      genres?: string;
      watchProviders?: string;
      year?: number;
      sort?: string;
      region?: string;
      page?: number;
      originCountry?: string;
      airDateGte?: string;
      airDateLte?: string;
    } = {},
  ): Promise<TmdbSearchResult> {
    let sortBy = options.sort ?? 'popularity.desc';
    if (type === 'tv' && sortBy === 'primary_release_date.desc') {
      sortBy = 'first_air_date.desc';
    }

    const params: Record<string, string | number | boolean> = {
      language: 'ko-KR',
      watch_region: options.region ?? 'KR',
      with_watch_monetization_types: 'flatrate|rent|buy|free|ads',
      page: options.page ?? 1,
      sort_by: sortBy,
      include_adult: false,
    };

    if (options.sort === 'vote_average.desc') {
      params['vote_count.gte'] = 50;
    }

    if (options.genres) {
      params.with_genres = options.genres;
    }
    if (options.watchProviders) {
      params.with_watch_providers = options.watchProviders;
    }
    if (options.year) {
      if (type === 'movie') {
        params.primary_release_year = options.year;
      } else {
        params.first_air_date_year = options.year;
      }
    }
    if (options.originCountry) {
      params.with_origin_country = options.originCountry;
    }
    if (options.airDateGte) {
      if (type === 'tv') {
        params['first_air_date.gte'] = options.airDateGte;
      } else {
        params['release_date.gte'] = options.airDateGte;
      }
    }
    if (options.airDateLte) {
      if (type === 'tv') {
        params['first_air_date.lte'] = options.airDateLte;
      } else {
        params['release_date.lte'] = options.airDateLte;
      }
    }

    return this.request<TmdbSearchResult>(`/discover/${type}`, { params });
  }
}
