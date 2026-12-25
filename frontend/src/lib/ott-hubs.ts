import { OTT_PROVIDERS } from '@/types/content';

export type OttHubType = 'movie' | 'tv';

export interface OttHub {
  /** 주소에 쓰는 이름. 색인된 뒤에는 바꾸지 않는다. */
  slug: string;
  /** backend OTT_PROVIDERS의 id */
  apiId: string;
  name: string;
  logo: string;
}

// 작품이 충분한 OTT만 모음 페이지를 만든다. 순서는 화면에 보이는 순서다.
const HUB_SOURCES = [
  { slug: 'netflix', apiId: 'netflix', tmdbId: 8 },
  { slug: 'tving', apiId: 'tving', tmdbId: 1883 },
  { slug: 'watcha', apiId: 'watcha', tmdbId: 97 },
  { slug: 'wavve', apiId: 'wavve', tmdbId: 356 },
  { slug: 'disney-plus', apiId: 'disney_plus', tmdbId: 337 },
] as const;

export const OTT_HUBS: OttHub[] = HUB_SOURCES.flatMap(
  ({ slug, apiId, tmdbId }) => {
    const provider = OTT_PROVIDERS.find(({ id }) => id === tmdbId);
    return provider
      ? [{ slug, apiId, name: provider.name, logo: provider.logo }]
      : [];
  },
);

export const OTT_HUB_TYPES: { type: OttHubType; label: string }[] = [
  { type: 'movie', label: '영화' },
  { type: 'tv', label: '시리즈' },
];

export function ottHubPath(slug: string, type: OttHubType): string {
  return `/ott/${slug}/${type}`;
}

export const OTT_HUB_PATHS: string[] = OTT_HUBS.flatMap(({ slug }) =>
  OTT_HUB_TYPES.map(({ type }) => ottHubPath(slug, type)),
);
