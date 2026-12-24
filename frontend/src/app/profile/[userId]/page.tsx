import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import ErrorWithRetry from '@/components/common/ErrorWithRetry';
import { fetchApi, isInvalidOrMissingResource } from '@/lib/fetcher';
import { getVisitorHeaders } from '@/lib/visitor-headers';
import type { PublicProfile } from '@/types/auth';
import type { ReviewsResponse } from '@/types/review';
import PublicProfileClient from './PublicProfileClient';

interface PageProps {
  params: Promise<{ userId: string }>;
}

// users.id는 PostgreSQL integer다.
const MAX_USER_ID = 2_147_483_647;

// parseInt는 '7/../x'도 7로 읽으므로 숫자로만 된 주소만 받는다.
function parseUserId(value: string): number | null {
  return /^\d{1,10}$/.test(value) && Number(value) <= MAX_USER_ID
    ? Number(value)
    : null;
}

// 방문자별 헤더가 cache key에 들어가므로 저장하지 않는다. 한 요청 안의 중복 호출은 합쳐진다.
async function fetchPublicProfile(id: number): Promise<PublicProfile> {
  return fetchApi<PublicProfile>(`/users/${id}/profile`, {
    cache: 'no-store',
    headers: await getVisitorHeaders(),
  });
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { userId } = await params;
  const id = parseUserId(userId);
  if (id === null) return { title: 'filmott' };

  try {
    const profile = await fetchPublicProfile(id);
    return {
      title: `${profile.nickname}의 프로필 - filmott`,
      description: `${profile.nickname}의 활동 내역을 확인하세요.`,
      alternates: {
        canonical: `/profile/${id}`,
      },
    };
  } catch {
    return { title: 'filmott', robots: { index: false } };
  }
}

export default async function PublicProfilePage({ params }: PageProps) {
  const { userId } = await params;
  const id = parseUserId(userId);
  if (id === null) notFound();

  let profile: PublicProfile;
  try {
    profile = await fetchPublicProfile(id);
  } catch (error) {
    if (isInvalidOrMissingResource(error)) notFound();
    return (
      <ErrorWithRetry
        title="프로필을 불러오지 못했습니다"
        message="요청이 많거나 일시적인 문제가 있습니다. 잠시 후 다시 시도해주세요."
      />
    );
  }

  let reviews: ReviewsResponse = { data: [], total: 0, page: 1, totalPages: 0 };
  try {
    reviews = await fetchApi<ReviewsResponse>(
      `/reviews/user/${id}?page=1&limit=10`,
      { cache: 'no-store', headers: await getVisitorHeaders() },
    );
  } catch {
    // 리뷰 조회 실패 시 빈 목록
  }

  return <PublicProfileClient profile={profile} reviews={reviews} />;
}
