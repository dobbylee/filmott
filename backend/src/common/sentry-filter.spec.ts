import { NotFoundException } from '@nestjs/common';
import { AxiosError, AxiosHeaders } from 'axios';
import { httpHeadersToSpanAttributes } from '@sentry/core';
import type {
  Breadcrumb,
  Event,
  EventHint,
  SpanJSON,
  TransactionEvent,
} from '@sentry/core';
import {
  filterSentryEvent,
  sanitizeSentryBreadcrumb,
  sanitizeSentrySpan,
  sanitizeSentryTransaction,
} from './sentry-filter';

describe('filterSentryEvent', () => {
  it('콘텐츠 상세 404는 Sentry로 보내지 않아야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/api/contents/movie/999999' },
      transaction: 'GET /api/contents/movie/:tmdbId',
    };
    const hint: EventHint = {
      originalException: new NotFoundException('콘텐츠를 찾을 수 없습니다.'),
    };

    expect(filterSentryEvent(event, hint)).toBeNull();
  });

  it('인물 상세와 크레딧 404는 Sentry로 보내지 않아야 한다', () => {
    const detailEvent: Event = {
      request: { url: 'https://filmott.kr/api/contents/person/999999' },
    };
    const creditsEvent: Event = {
      request: {
        url: 'https://filmott.kr/api/contents/person/999999/credits',
      },
    };
    const hint: EventHint = {
      originalException: new NotFoundException('인물을 찾을 수 없습니다.'),
    };

    expect(filterSentryEvent(detailEvent, hint)).toBeNull();
    expect(filterSentryEvent(creditsEvent, hint)).toBeNull();
  });

  it('콘텐츠/인물 상세 경로가 아닌 404는 유지해야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/api/reviews/999999' },
    };
    const hint: EventHint = {
      originalException: new NotFoundException('리뷰를 찾을 수 없습니다.'),
    };

    expect(filterSentryEvent(event, hint)).toEqual(event);
  });

  describe('TMDB 일시 오류', () => {
    afterEach(() => jest.restoreAllMocks());

    const tmdbError = (status?: number) => {
      const config = {
        headers: new AxiosHeaders(),
        baseURL: 'https://api.themoviedb.org/3',
      };
      return new AxiosError(
        'fixture',
        undefined,
        config,
        null,
        status === undefined
          ? undefined
          : { status, statusText: '', headers: {}, config, data: {} },
      );
    };
    const filter = (error: unknown) =>
      filterSentryEvent({ tags: { existing: 'yes' } } as Event, {
        originalException: error,
      });

    it.each([undefined, 429, 500, 503])(
      '상태 %s는 표본 밖이면 버리고 표본이면 비율을 표시해야 한다',
      (status) => {
        const random = jest.spyOn(Math, 'random').mockReturnValue(0.1);
        expect(filter(tmdbError(status))).toBeNull();
        random.mockReturnValue(0.099);
        expect(filter(tmdbError(status))?.tags).toEqual({
          existing: 'yes',
          sample_rate: '0.1',
        });
      },
    );

    it('인증 오류와 다른 예외는 표본과 관계없이 유지해야 한다', () => {
      jest.spyOn(Math, 'random').mockReturnValue(0.99);
      expect(filter(tmdbError(401))?.tags).toEqual({ existing: 'yes' });
      expect(filter(new Error('fixture'))?.tags).toEqual({ existing: 'yes' });
    });
  });

  it('404가 아닌 AxiosError는 유지해야 한다', () => {
    const event: Event = {
      request: { url: 'https://filmott.kr/api/contents/person/999999' },
    };
    const error = new AxiosError(
      'Request failed with status code 500',
      'ERR_BAD_RESPONSE',
      { headers: new AxiosHeaders() },
      null,
      {
        status: 500,
        statusText: 'Internal Server Error',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: {},
      },
    );

    expect(filterSentryEvent(event, { originalException: error })).toEqual(
      event,
    );
  });

  it('KOBIS HTTP breadcrumb의 key만 제거하고 진단 정보는 유지해야 한다', () => {
    const breadcrumb: Breadcrumb = {
      category: 'http',
      data: {
        url: 'https://www.kobis.or.kr/list?key=kobis-test-secret&targetDt=20260902',
        'http.query': '?key=kobis-test-secret&targetDt=20260902',
        'http.method': 'GET',
        status_code: 200,
      },
      type: 'http',
    };

    expect(sanitizeSentryBreadcrumb(breadcrumb)).toEqual({
      ...breadcrumb,
      data: {
        url: 'https://www.kobis.or.kr/list?key=[REDACTED]&targetDt=20260902',
        'http.query': '?key=[REDACTED]&targetDt=20260902',
        'http.method': 'GET',
        status_code: 200,
      },
    });
    expect(JSON.stringify(breadcrumb)).toContain('kobis-test-secret');
  });

  it('오류 event의 query와 TMDB Authorization 정보를 함께 제거해야 한다', () => {
    const event: Event = {
      breadcrumbs: [
        {
          category: 'http',
          data: {
            'http.query': '?api_key=tmdb-query-secret&language=ko-KR&region=KR',
          },
        },
      ],
      extra: {
        axios: {
          headers: {
            Authorization: 'Bearer tmdb-header-secret',
            'proxy-authorization': 'Bearer proxy-header-secret',
            Cookie: 'session=cookie-secret',
            'Set-Cookie': 'refresh=set-cookie-secret',
            Accept: 'application/json',
          },
          params: {
            key: 'kobis-param-secret',
            targetDt: '20260902',
          },
        },
      },
    };

    const sanitized = filterSentryEvent(event, {});
    const payload = JSON.stringify(sanitized);

    expect(payload).not.toContain('tmdb-query-secret');
    expect(payload).not.toContain('tmdb-header-secret');
    expect(payload).not.toContain('proxy-header-secret');
    expect(payload).not.toContain('cookie-secret');
    expect(payload).not.toContain('set-cookie-secret');
    expect(payload).not.toContain('kobis-param-secret');
    expect(payload).toContain('api_key=[REDACTED]');
    expect(payload).toContain('"Authorization":"[REDACTED]"');
    expect(payload).toContain('"key":"[REDACTED]"');
    expect(payload).toContain('"targetDt":"20260902"');
    expect(payload).toContain('"Accept":"application/json"');
  });

  it('공식 request query tuple과 cookies 구조를 정제해야 한다', () => {
    const event: Event = {
      request: {
        query_string: [
          ['key', 'kobis-tuple-secret'],
          ['targetDt', '20260902'],
        ],
        cookies: {
          session: 'session-cookie-secret',
          preference: 'preference-cookie-secret',
        },
      },
    };

    const sanitized = filterSentryEvent(event, {});
    const payload = JSON.stringify(sanitized);

    expect(payload).not.toContain('kobis-tuple-secret');
    expect(payload).not.toContain('session-cookie-secret');
    expect(payload).not.toContain('preference-cookie-secret');
    expect(sanitized?.request?.query_string).toEqual([
      ['key', '[REDACTED]'],
      ['targetDt', '20260902'],
    ]);
    expect(sanitized?.request?.cookies).toEqual({
      session: '[REDACTED]',
      preference: '[REDACTED]',
    });
  });

  it('소셜 로그인 code와 state만 가리고 오류 메시지의 code는 유지해야 한다', () => {
    const event = filterSentryEvent(
      {
        message: 'connect failed code=ETIMEDOUT',
        request: {
          url: 'https://filmott.kr/api/auth/kakao/callback?code=oauth-secret&state=state-secret',
          query_string: 'code=oauth-secret&state=state-secret',
        },
        breadcrumbs: [
          { data: { 'http.query': '?state=state-secret&code=oauth-secret' } },
        ],
      } as Event,
      {},
    );
    const payload = JSON.stringify(event);

    expect(payload).not.toContain('oauth-secret');
    expect(payload).not.toContain('state-secret');
    expect(payload).toContain('code=ETIMEDOUT');
    expect(payload).toContain('/api/auth/kakao/callback');
  });

  it('지원하는 민감 query parameter 이름을 모두 정제해야 한다', () => {
    const breadcrumb: Breadcrumb = {
      category: 'http',
      data: {
        'http.query':
          '?key=key-secret&api_key=api-key-secret&apikey=apikey-secret&token=token-secret&access_token=access-token-secret&auth=auth-secret&authorization=authorization-secret&targetDt=20260902',
      },
    };

    const sanitized = sanitizeSentryBreadcrumb(breadcrumb);
    const payload = JSON.stringify(sanitized);

    for (const secret of [
      'key-secret',
      'api-key-secret',
      'apikey-secret',
      'token-secret',
      'access-token-secret',
      'auth-secret',
      'authorization-secret',
    ]) {
      expect(payload).not.toContain(secret);
    }
    expect(payload.match(/\[REDACTED\]/g)).toHaveLength(7);
    expect(payload).toContain('targetDt=20260902');
  });

  it('transaction event의 breadcrumb와 span 비밀값을 제거해야 한다', () => {
    const event: TransactionEvent = {
      type: 'transaction',
      transaction: 'GET /api/rankings',
      breadcrumbs: [
        {
          category: 'http',
          data: {
            url: 'https://www.kobis.or.kr/list?key=kobis-breadcrumb-secret&targetDt=20260902',
          },
        },
      ],
      spans: [
        {
          data: {
            'http.query': '?key=kobis-span-secret&targetDt=20260902',
            'http.method': 'GET',
          },
          span_id: '0123456789abcdef',
          start_timestamp: 1,
          trace_id: '0123456789abcdef0123456789abcdef',
        },
      ],
    };

    const sanitized = sanitizeSentryTransaction(event);
    const payload = JSON.stringify(sanitized);

    expect(payload).not.toContain('kobis-breadcrumb-secret');
    expect(payload).not.toContain('kobis-span-secret');
    expect(payload).toContain('targetDt=20260902');
    expect(payload).toContain('"http.method":"GET"');
  });

  it('standalone span의 query와 flattened Authorization 값을 제거해야 한다', () => {
    const span: SpanJSON = {
      data: {
        'http.query': '?token=span-query-secret&language=ko-KR',
        'http.request.header.authorization': 'Bearer tmdb-span-secret',
        'http.method': 'GET',
      },
      span_id: '0123456789abcdef',
      start_timestamp: 1,
      trace_id: '0123456789abcdef0123456789abcdef',
    };

    const sanitized = sanitizeSentrySpan(span);
    const payload = JSON.stringify(sanitized);

    expect(payload).not.toContain('span-query-secret');
    expect(payload).not.toContain('tmdb-span-secret');
    expect(sanitized.data['http.query']).toBe(
      '?token=[REDACTED]&language=ko-KR',
    );
    expect(sanitized.data['http.request.header.authorization']).toBe(
      '[REDACTED]',
    );
    expect(sanitized.data['http.method']).toBe('GET');
  });

  it('SDK가 cookie별 key로 나눈 요청·응답 cookie 값을 모두 가려야 한다', () => {
    // 설치된 SDK가 incoming request span에 싣는 실제 형태다.
    // filmott_social_signup은 SDK의 민감 cookie 이름 목록에 없어 SDK가 가리지 않는다.
    const data = {
      ...httpHeadersToSpanAttributes({
        cookie:
          'filmott_social_signup=signup-cookie-secret; refresh_token=refresh-cookie-secret; theme=dark',
        'user-agent': 'Mozilla/5.0',
      }),
      ...httpHeadersToSpanAttributes(
        { 'set-cookie': 'filmott_social_signup=set-cookie-secret; Path=/' },
        false,
        'response',
      ),
    };
    expect(data).toMatchObject({
      'http.request.header.cookie.filmott_social_signup':
        'signup-cookie-secret',
      'http.response.header.set_cookie.filmott_social_signup':
        'set-cookie-secret',
    });

    const event: TransactionEvent = {
      type: 'transaction',
      contexts: {
        trace: {
          span_id: '0123456789abcdef',
          trace_id: '0123456789abcdef0123456789abcdef',
          data,
        },
      },
    };
    const payload = JSON.stringify(sanitizeSentryTransaction(event));
    const spanPayload = JSON.stringify(
      sanitizeSentrySpan({
        data,
        span_id: '0123456789abcdef',
        start_timestamp: 1,
        trace_id: '0123456789abcdef0123456789abcdef',
      }),
    );

    for (const sanitized of [payload, spanPayload]) {
      expect(sanitized).not.toContain('signup-cookie-secret');
      expect(sanitized).not.toContain('set-cookie-secret');
      expect(sanitized).not.toContain('"dark"');
      expect(sanitized).toContain(
        '"http.request.header.user_agent":"Mozilla/5.0"',
      );
    }
  });

  it('순환 객체와 배열을 안전하게 끊고 비밀값 정제를 유지해야 한다', () => {
    const circularObject: Record<string, unknown> = {
      url: 'https://www.kobis.or.kr/list?key=circular-secret&targetDt=20260902',
    };
    circularObject.self = circularObject;
    const circularArray: unknown[] = [];
    circularArray.push(circularArray);
    const event: Event = {
      extra: {
        circularObject,
        circularArray,
      },
    };

    const sanitized = filterSentryEvent(event, {});
    const payload = JSON.stringify(sanitized);

    expect(payload).not.toContain('circular-secret');
    expect(sanitized?.extra?.circularObject).toEqual({
      url: 'https://www.kobis.or.kr/list?key=[REDACTED]&targetDt=20260902',
      self: '[Circular]',
    });
    expect(sanitized?.extra?.circularArray).toEqual(['[Circular]']);
  });

  it('다른 branch의 공유 객체를 순환 참조로 오판하지 않아야 한다', () => {
    const shared = { language: 'ko-KR', region: 'KR' };
    const event: Event = {
      extra: {
        first: shared,
        second: shared,
      },
    };

    const sanitized = filterSentryEvent(event, {});

    expect(sanitized?.extra?.first).toEqual(shared);
    expect(sanitized?.extra?.second).toEqual(shared);
  });
});
