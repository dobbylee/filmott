import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, AxiosHeaders } from 'axios';
import { render } from '@testing-library/react';
import { createElement } from 'react';
import { EXPLICIT_REPORT_TAG, EXPLICIT_REPORT_TAGS } from '@/lib/sentry-browser';

const captureException = vi.fn();
const captureMessage = vi.fn();
vi.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: (...args: unknown[]) => captureMessage(...args),
}));

const { captureAuthFailure, captureAuthFailureMessage } = await import('@/lib/auth-error-reporting');
function httpError(status: number | undefined): AxiosError {
  const config = { headers: new AxiosHeaders(), method: 'post', url: '/auth/login' };
  return new AxiosError(
    'Request failed',
    status === undefined ? 'ERR_NETWORK' : 'ERR_BAD_RESPONSE',
    config,
    undefined,
    status === undefined
      ? undefined
      : { status, statusText: '', headers: {}, config, data: { message: 'secret detail' } },
  );
}

function reportedTags(): Record<string, string> {
  return captureException.mock.calls.at(-1)?.[1].tags;
}

const { default: GlobalError } = await import('@/app/global-error');

describe('auth 실패 보고', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('예외 보고는 표본에서 빠지도록 명시적 보고 표시를 붙여야 한다', () => {
    captureAuthFailure(new AxiosError('fail'), { flow: 'social_auth_callback' });
    expect(captureException.mock.calls[0][1].tags).toMatchObject({
      ...EXPLICIT_REPORT_TAGS,
      feature: 'auth',
      auth_flow: 'social_auth_callback',
    });
  });

  it.each([
    ['admin_login', 401],
    ['admin_login', 400],
    ['admin_login', 429],
    ['social_signup_complete', 409],
    ['social_signup_complete', 422],
  ] as const)('사용자 입력으로 생기는 예상된 실패(%s %s)는 일반 표본을 타야 한다', (flow, status) => {
    captureAuthFailure(httpError(status), { flow });
    expect(reportedTags()).not.toHaveProperty(EXPLICIT_REPORT_TAG);
    expect(reportedTags()).toMatchObject({ feature: 'auth', auth_flow: flow });
  });

  it.each([
    ['admin_login', 500],
    ['admin_login', 503],
    ['admin_login', 403],
    ['admin_login', undefined],
    ['social_signup_complete', 500],
    ['social_signup_complete', undefined],
    ['social_session_restore', 401],
    ['social_session_restore', 409],
  ] as const)('서버 오류·네트워크·예상하지 못한 실패(%s %s)는 표본 없이 보내야 한다', (flow, status) => {
    captureAuthFailure(httpError(status), { flow });
    expect(reportedTags()).toMatchObject(EXPLICIT_REPORT_TAGS);
  });

  it('axios 밖의 예외는 상태를 알 수 없으므로 표본 없이 보내야 한다', () => {
    captureAuthFailure(new Error('unexpected'), { flow: 'admin_login' });
    expect(reportedTags()).toMatchObject(EXPLICIT_REPORT_TAGS);
  });

  it('메시지 보고도 명시적 보고 표시를 붙여야 한다', () => {
    captureAuthFailureMessage('missing status', { flow: 'social_session_restore' });
    expect(captureMessage.mock.calls[0][1].tags).toMatchObject(EXPLICIT_REPORT_TAGS);
  });

  it('임의 오류를 보내는 global-error는 명시적 보고 표시 없이 표본에 맡겨야 한다', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = new Error('render failed');
    render(createElement(GlobalError, { error, reset: () => {} }));
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(captureException.mock.calls[0][0]).toBe(error);
    expect(JSON.stringify(captureException.mock.calls[0][1] ?? {})).not.toContain(EXPLICIT_REPORT_TAG);
  });
});
