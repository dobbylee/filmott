/**
 * 서버에서 backend를 호출할 주소. 운영에서는 같은 slot의 backend로 바로 연결해
 * 공개 도메인과 Cloudflare를 다시 거치지 않는다.
 */
export const SERVER_API_BASE =
  process.env.API_INTERNAL_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  'http://localhost:3001/api';

// 내부 호출은 Nginx의 30초 제한을 거치지 않으므로 여기서 끊는다.
const SERVER_API_TIMEOUT_MS = 25_000;

/**
 * 서버 요청이 끝나지 않으면 onTimeout의 오류로 실패시킨다.
 * AbortSignal을 넘기면 React의 같은 요청 합치기가 꺼지므로 사용하지 않는다.
 */
export async function withServerTimeout<T>(
  request: Promise<T>,
  onTimeout: () => Error = () => new Error('backend 응답 시간 초과'),
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), SERVER_API_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
