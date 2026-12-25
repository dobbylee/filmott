import { HttpService } from '@nestjs/axios';
import { BadGatewayException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import { sanitizeExternalApiError } from '../../common/external-api-error.util';

export const STREAMING_API_NAME = 'Streaming Availability';
/** 무료 요금제가 월 1,000회라 수집 한 번의 호출 수를 제한한다. */
const MAX_UPCOMING_PAGES = 4;
const UPCOMING_CATALOGS =
  'netflix,disney,prime.subscription,apple.subscription';

export interface StreamingShow {
  tmdbId: number;
  type: 'movie' | 'tv';
  year: number | null;
}

export interface UpcomingChange extends StreamingShow {
  serviceId: string;
  /** 공개 시각(Unix 초) */
  timestamp: number;
  season: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const asInteger = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) ? value : null;

/** TMDB ID가 없는 작품은 우리 작품과 연결할 수 없어 null이다. */
function parseShow(value: unknown): StreamingShow | null {
  if (!isRecord(value) || typeof value.tmdbId !== 'string') return null;
  const match = /^(movie|tv)\/([1-9]\d{0,9})$/.exec(value.tmdbId);
  if (!match) return null;
  return {
    type: match[1] === 'tv' ? 'tv' : 'movie',
    tmdbId: Number(match[2]),
    year: asInteger(value.releaseYear) ?? asInteger(value.firstAirYear),
  };
}

/** 한국 OTT의 인기작과 공개 예정작. https://docs.movieofthenight.com */
@Injectable()
export class StreamingAvailabilityService {
  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {}

  isConfigured(): boolean {
    return Boolean(
      this.configService.get<string>('STREAMING_AVAILABILITY_API_KEY'),
    );
  }

  async getTopShows(
    serviceId: string,
    type: 'movie' | 'tv',
  ): Promise<StreamingShow[]> {
    const data = await this.get('/shows/top', {
      country: 'kr',
      service: serviceId,
      show_type: type === 'tv' ? 'series' : 'movie',
    });
    if (!Array.isArray(data)) throw this.invalidResponse('/shows/top');
    return data
      .map(parseShow)
      .filter((show): show is StreamingShow => show?.type === type);
  }

  /** 앞으로 31일 안에 공개될 작품(show) 또는 시즌(season). 날짜 미정은 뺀다. */
  async getUpcoming(itemType: 'show' | 'season'): Promise<UpcomingChange[]> {
    const upcoming: UpcomingChange[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_UPCOMING_PAGES; page++) {
      const data = await this.get('/changes', {
        country: 'kr',
        change_type: 'upcoming',
        item_type: itemType,
        catalogs: UPCOMING_CATALOGS,
        ...(cursor ? { cursor } : {}),
      });
      if (
        !isRecord(data) ||
        !Array.isArray(data.changes) ||
        !isRecord(data.shows)
      ) {
        throw this.invalidResponse('/changes');
      }
      for (const change of data.changes as unknown[]) {
        if (!isRecord(change) || !isRecord(change.service)) continue;
        const show = parseShow(data.shows[String(change.showId)]);
        const timestamp = asInteger(change.timestamp);
        const serviceId = change.service.id;
        if (!show || timestamp === null || typeof serviceId !== 'string') {
          continue;
        }
        upcoming.push({
          ...show,
          serviceId,
          timestamp,
          season: asInteger(change.season),
        });
      }
      if (data.hasMore !== true || typeof data.nextCursor !== 'string') break;
      cursor = data.nextCursor;
    }
    return upcoming;
  }

  private async get(
    path: string,
    params: Record<string, string>,
  ): Promise<unknown> {
    try {
      const { data } = await firstValueFrom(
        this.httpService.get<unknown>(path, { params }),
      );
      return data;
    } catch (error) {
      throw sanitizeExternalApiError(STREAMING_API_NAME, error, path);
    }
  }

  private invalidResponse(path: string): BadGatewayException {
    return new BadGatewayException(
      `${STREAMING_API_NAME} ${path} 응답 형식이 올바르지 않습니다.`,
    );
  }
}
