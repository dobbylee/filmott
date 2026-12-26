'use client';

import { useEffect } from 'react';
import api from '@/lib/api';

/**
 * [동기화 주의]
 * 백엔드 backend/src/common/constants.ts의 CONTENT_DETAIL_TTL_MS와 같아야 한다.
 */
const REFRESH_AFTER_MS = 72 * 60 * 60 * 1000;

// 캐시된 화면은 갱신이 끝난 뒤에도 이전 updatedAt을 보여 주므로 같은 탭에서 되풀이하지 않는다.
const requested = new Set<string>();

interface ContentDetailRefresherProps {
  tmdbId: string;
  contentType: string;
  updatedAt: string;
}

/**
 * 저장된 지 오래된 작품의 갱신을 화면이 뜬 뒤 요청한다.
 * 서버 렌더링이 아니라 여기서 요청해 JavaScript를 실행하지 않는 봇의 방문으로는 갱신하지 않는다.
 * 새 정보는 다음 방문부터 보인다.
 */
export default function ContentDetailRefresher({
  tmdbId,
  contentType,
  updatedAt,
}: ContentDetailRefresherProps) {
  useEffect(() => {
    const path = `/contents/${contentType}/${tmdbId}/refresh`;
    // 화면이 오래된 캐시일 수 있으므로 갱신이 정말 필요한지는 백엔드가 다시 확인한다.
    const isStale = Date.now() - Date.parse(updatedAt) >= REFRESH_AFTER_MS;
    if (!isStale || requested.has(path)) return;

    requested.add(path);
    // 화면에는 이미 저장된 정보가 있으므로 실패해도 알리지 않는다.
    api.post(path).catch(() => undefined);
  }, [tmdbId, contentType, updatedAt]);

  return null;
}
