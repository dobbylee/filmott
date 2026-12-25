import RankingCarousel from '@/components/ranking/RankingCarousel';
import type { RankingItem } from '@/components/ranking/RankingCard';

type HighlightContent = NonNullable<RankingItem['content']>;

/** GET /api/highlights */
export interface Highlights {
  popular: {
    service: { id: string; name: string };
    contents: HighlightContent[];
  }[];
  upcoming: {
    serviceName: string;
    releaseDate: string;
    season: number | null;
    content: HighlightContent;
  }[];
}

export const POPULAR_TITLE = '지금 OTT 인기작';

/** 2027-01-06 → 1월 6일 */
function formatReleaseDate(date: string): string {
  const [, month, day] = date.split('-').map(Number);
  return `${month}월 ${day}일`;
}

/**
 * OTT가 공개한 한국 인기작과 공개 예정작. 출처 순위에 빠진 작품이 있어 순위 번호는
 * 표시하지 않는다.
 */
export default function HighlightSections({
  highlights: { popular, upcoming },
}: {
  highlights: Highlights;
}) {
  return (
    <>
      {popular.length > 0 && (
        <RankingCarousel
          title={POPULAR_TITLE}
          tabs={popular.map(({ service, contents }) => ({
            label: service.name,
            items: contents.map((content) => ({ id: content.id, content })),
          }))}
        />
      )}
      {upcoming.length > 0 && (
        <RankingCarousel
          title="곧 공개돼요"
          items={upcoming.map(
            ({ serviceName, releaseDate, season, content }) => ({
              id: content.id,
              content,
              badge: formatReleaseDate(releaseDate),
              note: season === null ? serviceName : `${serviceName} · 시즌 ${season}`,
            }),
          )}
        />
      )}
    </>
  );
}
