import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Event, EventHint } from '@sentry/core';
import { ApiError } from '@/lib/fetcher';
import { filterSentryEvent } from '@/lib/sentry-filter';

describe('filterSentryEvent', () => {
  it('작품 상세 404는 Sentry로 보내지 않아야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/contents/movie/999999' },
      transaction: 'GET /contents/movie/:tmdbId',
    };
    const hint: EventHint = {
      originalException: new ApiError('찾을 수 없습니다.', 404, 'Not Found'),
    };

    expect(filterSentryEvent(event, hint)).toBeNull();
  });

  it('인물 상세 404는 Sentry로 보내지 않아야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/person/999999' },
    };
    const hint: EventHint = {
      originalException: new ApiError('찾을 수 없습니다.', 404, 'Not Found'),
    };

    expect(filterSentryEvent(event, hint)).toBeNull();
  });

  it('대상 경로가 아닌 404는 유지해야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/profile/999999' },
    };
    const hint: EventHint = {
      originalException: new ApiError('찾을 수 없습니다.', 404, 'Not Found'),
    };

    expect(filterSentryEvent(event, hint)).toBe(event);
  });

  describe('SSR의 backend 오류', () => {
    afterEach(() => vi.restoreAllMocks());

    const filter = (error: unknown) =>
      filterSentryEvent({ tags: { existing: 'yes' } } as Event, {
        originalException: error,
      });

    it('backend가 직접 보고하는 500은 중복해서 보내지 않아야 한다', () => {
      expect(filter(new ApiError('fixture', 500, ''))).toBeNull();
    });

    it.each([429, 502, 503, 504])(
      '일시 오류 %s는 표본만 보내고 비율을 표시해야 한다',
      (status) => {
        const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
        expect(filter(new ApiError('fixture', status, ''))).toBeNull();
        random.mockReturnValue(0.099);
        expect(filter(new ApiError('fixture', status, ''))?.tags).toEqual({
          existing: 'yes',
          sample_rate: '0.1',
        });
      },
    );

    it('다른 번들의 ApiError도 name과 status로 판별해야 한다', () => {
      const error = Object.assign(new Error('fixture'), {
        name: 'ApiError',
        status: 500,
      });
      expect(filter(error)).toBeNull();
    });

    it('연결 실패와 일반 예외는 항상 유지해야 한다', () => {
      vi.spyOn(Math, 'random').mockReturnValue(0.99);
      expect(filter(new TypeError('fetch failed'))).not.toBeNull();
      expect(
        filter(Object.assign(new Error('other'), { status: 500 })),
      ).not.toBeNull();
    });
  });
});
