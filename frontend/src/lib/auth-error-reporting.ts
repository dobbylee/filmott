import * as Sentry from '@sentry/nextjs';
import { isAxiosError } from 'axios';
import { EXPLICIT_REPORT_TAGS } from './sentry-browser';

type AuthFailureFlow =
  | 'admin_login'
  | 'social_auth_callback'
  | 'social_session_restore'
  | 'social_signup_complete';

interface AuthFailureContext {
  flow: AuthFailureFlow;
  reason?: string;
}

function getAxiosErrorContext(error: unknown) {
  if (!isAxiosError(error)) {
    return {};
  }

  return {
    status: error.response?.status,
    code: error.code,
    method: error.config?.method?.toUpperCase(),
    url: error.config?.url,
  };
}

// 사용자가 입력한 값으로 생기는 실패(잘못된 비밀번호, 닉네임 중복, 요청 제한)는 자주 생기고 예상된 응답이다.
// 이런 실패는 일반 표본을 타게 하고, 서버 오류·네트워크·예상하지 못한 실패만 표본 없이 보낸다.
// 세션 복원은 사용자 입력이 없으므로 4xx도 예상하지 못한 실패로 본다.
const USER_INPUT_FLOWS = new Set<AuthFailureFlow>(['admin_login', 'social_signup_complete']);
const EXPECTED_INPUT_STATUSES = new Set([400, 401, 409, 422, 429]);

function isExpectedInputFailure(error: unknown, flow: AuthFailureFlow): boolean {
  if (!USER_INPUT_FLOWS.has(flow) || !isAxiosError(error)) return false;
  const status = error.response?.status;
  return status !== undefined && EXPECTED_INPUT_STATUSES.has(status);
}

function getTags(context: AuthFailureContext, error?: unknown): Record<string, string> {
  return {
    ...(isExpectedInputFailure(error, context.flow) ? {} : EXPLICIT_REPORT_TAGS),
    feature: 'auth',
    auth_flow: context.flow,
    ...(context.reason ? { auth_error_reason: context.reason } : {}),
  };
}

function getContext(error: unknown, context: AuthFailureContext) {
  return {
    flow: context.flow,
    ...(context.reason ? { reason: context.reason } : {}),
    ...getAxiosErrorContext(error),
  };
}

function createSanitizedError(error: unknown, flow: AuthFailureFlow): Error {
  if (!isAxiosError(error) && error instanceof Error) {
    return error;
  }

  const axiosContext = getAxiosErrorContext(error);
  const statusText =
    'status' in axiosContext && typeof axiosContext.status === 'number'
      ? ` (${axiosContext.status})`
      : '';

  return new Error(`Auth failure: ${flow}${statusText}`);
}

export function captureAuthFailure(
  error: unknown,
  context: AuthFailureContext,
) {
  Sentry.captureException(createSanitizedError(error, context.flow), {
    level: 'error',
    tags: getTags(context, error),
    contexts: {
      auth: getContext(error, context),
    },
  });
}

export function captureAuthFailureMessage(
  message: string,
  context: AuthFailureContext,
) {
  Sentry.captureMessage(message, {
    level: 'error',
    tags: getTags(context),
    contexts: {
      auth: getContext(undefined, context),
    },
  });
}
