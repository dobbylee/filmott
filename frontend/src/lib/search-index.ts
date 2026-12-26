import {
  OTT_PROVIDERS,
  type ContentDetail,
  type PersonCredit,
  type PersonCreditsResult,
  type PersonDetail,
} from '@/types/content';
import type { ContentStats } from '@/types/review';

function hasText(value?: string | null): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isCompleteCredit(credit: PersonCredit): boolean {
  return (
    hasText(credit.poster_path) &&
    (hasText(credit.release_date) || hasText(credit.first_air_date))
  );
}

export function isPersonSearchIndexable(
  person: PersonDetail,
  credits: PersonCreditsResult,
): boolean {
  if (!hasText(person.biography) && !hasText(person.profile_path)) {
    return false;
  }

  const uniqueCredits = new Set<string>();
  for (const credit of [...credits.cast, ...credits.crew]) {
    if (!isCompleteCredit(credit)) continue;
    uniqueCredits.add(`${credit.media_type}:${credit.id}`);
  }

  return uniqueCredits.size >= 3;
}

export function contentMetadataDescription(
  title: string,
  overview?: string | null,
): string {
  const normalizedOverview = overview?.trim();
  return normalizedOverview
    ? normalizedOverview.slice(0, 160)
    : `${title} 상세 정보`;
}

export function personMetadataDescription(
  name: string,
  biography?: string | null,
): string {
  const normalizedBiography = biography?.trim();
  return normalizedBiography
    ? normalizedBiography.slice(0, 160)
    : `${name}의 출연작 목록`;
}

const DESCRIPTION_MAX_LENGTH = 160;
const TITLE_MAX_OTTS = 2;
/**
 * 오래 갱신되지 않은 OTT 정보는 틀릴 수 있어 검색 문구에서 뺀다.
 * [동기화 주의]
 * 백엔드 backend/src/contents/services/content-indexing.service.ts의 PROVIDER_MAX_AGE_DAYS(OTT 모음)와 같아야 한다.
 */
const OTT_MAX_AGE_MS = 37 * 24 * 60 * 60 * 1000;

type SearchMetadataContent = Pick<ContentDetail, 'title'> &
  Partial<
    Pick<
      ContentDetail,
      | 'overview'
      | 'releaseDate'
      | 'director'
      | 'voteAverage'
      | 'voteCount'
      | 'watchProviders'
      | 'updatedAt'
    >
  >;

/**
 * 검색 결과에 보일 작품 title과 description.
 * 줄거리만으로는 다른 영화 사이트와 구분되지 않아 연도·OTT·평점·리뷰를 앞에 둔다.
 * OTT 정보는 며칠 늦을 수 있으므로 "지금 볼 수 있다"고 쓰지 않는다.
 */
export function contentSearchMetadata(
  content: SearchMetadataContent,
  stats: ContentStats | null,
): { title: string; description: string } {
  const year = content.releaseDate?.slice(0, 4);
  const isFresh =
    content.updatedAt !== undefined &&
    Date.now() - Date.parse(content.updatedAt) <= OTT_MAX_AGE_MS;
  const subscribed = new Set(
    isFresh
      ? content.watchProviders?.flatrate?.map(({ provider_id }) => provider_id)
      : [],
  );
  const otts = OTT_PROVIDERS.filter(({ id }) => subscribed.has(id)).map(
    ({ name }) => name,
  );
  const voteAverage = Number(content.voteAverage);
  const voteCount = Number(content.voteCount);
  const hasRating = voteAverage > 0 && voteCount > 0;
  const reviewCount = stats?.reviewCount ?? 0;

  const titleOtts = otts.slice(0, TITLE_MAX_OTTS).join('·');
  const title = [
    content.title,
    year && `(${year})`,
    titleOtts,
    hasRating || reviewCount > 0 ? '정보와 평점' : '정보',
  ]
    .filter(Boolean)
    .join(' ');

  const facts = [
    [year, content.director && `${content.director} 감독`]
      .filter(Boolean)
      .join(', '),
    otts.length > 0 && `구독 ${otts.join('·')}`,
    hasRating &&
      `TMDB 평점 ${voteAverage.toFixed(1)}(${voteCount.toLocaleString('ko-KR')}명)`,
    reviewCount > 0 && `filmott 리뷰 ${reviewCount}개`,
  ].filter(Boolean);
  const overview = content.overview?.trim();
  const description = [
    `${content.title}${facts.length > 0 ? ` - ${facts.join(' · ')}.` : ' 상세 정보.'}`,
    overview,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, DESCRIPTION_MAX_LENGTH);

  return { title, description };
}
