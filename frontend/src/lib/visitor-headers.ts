import { headers } from 'next/headers';

/**
 * SSR이 backend를 대신 호출할 때 방문자 IP를 전달한다. 없으면 backend의 요청 제한을
 * 모든 방문자가 함께 쓴다. X-Real-IP는 Nginx가 덮어쓰므로 방문자가 바꿀 수 없다.
 */
export async function getVisitorHeaders(): Promise<Record<string, string>> {
  const ip = (await headers()).get('x-real-ip');
  return ip ? { 'X-Forwarded-For': ip } : {};
}
