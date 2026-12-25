import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import ContentCard from '@/components/content/ContentCard';
import { fetchApi } from '@/lib/fetcher';
import { serializeJsonLd } from '@/lib/json-ld';
import {
  OTT_HUBS,
  OTT_HUB_TYPES,
  ottHubPath,
  type OttHub,
  type OttHubType,
} from '@/lib/ott-hubs';

interface ProviderContent {
  tmdbId: number;
  contentType: OttHubType;
  title: string;
  posterUrl: string;
  releaseDate: string;
  voteAverage: number;
  genreIds: number[];
}

interface ProviderContents {
  recent: ProviderContent[];
  popular: ProviderContent[];
}

interface OttHubPageProps {
  params: Promise<{ provider: string; type: string }>;
}

const SITE_URL = 'https://filmott.kr';
const SHARE_IMAGE = '/icons/og/og-image.png';
// 작품이 이보다 적으면 검색에 내보낼 만한 목록이 아니다.
const MIN_INDEXABLE_CONTENTS = 12;

export const revalidate = 21600;

export function generateStaticParams(): Array<{
  provider: string;
  type: string;
}> {
  return [];
}

function findHub(
  provider: string,
  type: string,
): { hub: OttHub; type: OttHubType; typeLabel: string } | null {
  const hub = OTT_HUBS.find(({ slug }) => slug === provider);
  const hubType = OTT_HUB_TYPES.find((item) => item.type === type);
  return hub && hubType
    ? { hub, type: hubType.type, typeLabel: hubType.label }
    : null;
}

function fetchProviderContents(
  hub: OttHub,
  type: OttHubType,
): Promise<ProviderContents> {
  return fetchApi<ProviderContents>(`/contents/providers/${hub.apiId}/${type}`, {
    next: { revalidate },
  });
}

export async function generateMetadata({
  params,
}: OttHubPageProps): Promise<Metadata> {
  const { provider, type } = await params;
  const found = findHub(provider, type);
  if (!found) notFound();

  const { hub, typeLabel } = found;
  const { popular } = await fetchProviderContents(hub, found.type);
  const title = `${hub.name} ${typeLabel} 인기작과 최근 1년 화제작`;
  const examples = popular.slice(0, 3).map((item) => item.title);
  const description =
    `${hub.name} 구독으로 제공되는 ${typeLabel}를 평가가 많은 순서로 모았습니다.` +
    (examples.length > 0 ? ` ${examples.join(', ')} 등` : '') +
    ' 작품 정보와 평점, 리뷰를 filmott에서 확인하세요.';
  const path = ottHubPath(hub.slug, found.type);

  return {
    title,
    description,
    alternates: { canonical: path },
    // layout의 openGraph와 합쳐지지 않고 통째로 바뀌므로 이미지와 사이트 정보도 적는다.
    openGraph: {
      type: 'website',
      locale: 'ko_KR',
      siteName: 'filmott',
      title,
      description,
      url: path,
      images: [SHARE_IMAGE],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [SHARE_IMAGE],
    },
    ...(popular.length < MIN_INDEXABLE_CONTENTS
      ? { robots: { index: false, follow: true } }
      : {}),
  };
}

function ContentSection({
  title,
  items,
}: {
  title: string;
  items: ProviderContent[];
}) {
  if (items.length === 0) return null;

  return (
    <section>
      <h2 className="mb-4 text-xl font-bold text-white">{title}</h2>
      <div className="grid grid-cols-2 gap-6 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
        {items.map((item) => (
          <ContentCard
            key={item.tmdbId}
            // 한 화면에 작품이 많아 상세를 미리 불러오면 서버 요청이 몰린다.
            prefetch={false}
            item={{
              id: item.tmdbId,
              media_type: item.contentType,
              title: item.title,
              poster_path: item.posterUrl.replace(/^.*\/t\/p\/[^/]+/, ''),
              release_date: item.releaseDate,
              vote_average: item.voteAverage,
              genre_ids: item.genreIds,
            }}
          />
        ))}
      </div>
    </section>
  );
}

const linkClass = (active: boolean) =>
  `rounded-full border px-4 py-2 text-sm font-medium transition-colors ${
    active
      ? 'border-transparent bg-gradient-to-r from-fuchsia-700 to-indigo-600 text-white'
      : 'border-white/10 bg-white/5 text-white/70 hover:bg-white/10 hover:text-white'
  }`;

export default async function OttHubPage({ params }: OttHubPageProps) {
  const { provider, type } = await params;
  const found = findHub(provider, type);
  if (!found) notFound();

  const { hub, typeLabel } = found;
  const { recent, popular } = await fetchProviderContents(hub, found.type);
  const recentIds = new Set(recent.map((item) => item.tmdbId));
  const rest = popular.filter((item) => !recentIds.has(item.tmdbId));
  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: `${hub.name} ${typeLabel}`,
    itemListElement: [...recent, ...rest].map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.title,
      url: `${SITE_URL}/contents/${item.contentType}/${item.tmdbId}`,
    })),
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-10 px-4 pb-20 pt-8">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: serializeJsonLd(itemList) }}
      />
      <header>
        <h1 className="text-2xl font-bold text-white md:text-3xl">
          {hub.name} {typeLabel}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
          {hub.name} 구독으로 제공되는 {typeLabel}를 TMDB 평가 수가 많은 순서로
          보여드려요. 제공 여부는 바뀔 수 있으니 보기 전에 {hub.name}에서
          확인하세요. OTT 정보 제공: JustWatch
        </p>
        <nav aria-label="영화와 시리즈" className="mt-5 flex flex-wrap gap-2">
          {OTT_HUB_TYPES.map((item) => (
            <Link
              key={item.type}
              href={ottHubPath(hub.slug, item.type)}
              aria-current={item.type === found.type ? 'page' : undefined}
              className={linkClass(item.type === found.type)}
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <nav aria-label="OTT" className="mt-3 flex flex-wrap gap-2">
          {OTT_HUBS.map((item) => (
            <Link
              key={item.slug}
              href={ottHubPath(item.slug, found.type)}
              aria-current={item.slug === hub.slug ? 'page' : undefined}
              className={linkClass(item.slug === hub.slug)}
            >
              {item.name}
            </Link>
          ))}
        </nav>
      </header>

      {popular.length === 0 && (
        <p className="py-16 text-center text-muted-foreground">
          지금 보여드릴 작품이 없습니다.
        </p>
      )}
      <ContentSection title="최근 1년 화제작" items={recent} />
      <ContentSection title={`인기 ${typeLabel}`} items={rest} />
    </div>
  );
}
