import {
  UserContext,
  FavoriteContent,
  GenreStat,
  WantToWatchContent,
} from './prompts/system-prompt';

export interface UserPreference {
  preferredGenres: string[]; // DB 장르명
  preferredCountries: string[]; // ISO 코드
  ottProviderNames: string[]; // TMDB provider_name
  hasData: boolean;
  excludeGenres: string[];
  excludePersonNames: string[]; // 감독만
}

// [동기화 주의] intent-analyzer.ts INTENT_SYSTEM_PROMPT의 OTT provider_name과 동일 유지
const OTT_ID_TO_TMDB_NAME: Record<string, string> = {
  netflix: 'Netflix',
  disney_plus: 'Disney Plus',
  watcha: 'Watcha',
  wavve: 'wavve',
  apple_tv_plus: 'Apple TV Plus',
  amazon_prime: 'Amazon Prime Video',
  tving: 'Tving',
  coupang_play: 'Coupang Play',
};

const MAX_GENRES = 5;
const MIN_GENRE_COUNT = 2;
const MAX_COUNTRIES = 2;
const MIN_DISLIKE_COUNT = 2;

function extractGenresFromStats(genreStats: GenreStat[]): string[] {
  const eligible = genreStats.filter((g) => g.count >= MIN_GENRE_COUNT);

  if (eligible.length === 0) {
    return [];
  }

  const scored = eligible.map((g) => ({
    genre: g.genre,
    score: parseFloat(g.avgRating) * Math.log2(g.count + 1),
  }));

  scored.sort((a, b) => b.score - a.score);

  return scored.slice(0, MAX_GENRES).map((s) => s.genre);
}

// 리뷰가 없는 작품이라 avgRating을 쓰지 않고 count만 본다.
function extractGenresFromWatchedGenres(watchedGenres: GenreStat[]): string[] {
  const sorted = [...watchedGenres].sort((a, b) => b.count - a.count);
  return sorted.slice(0, MAX_GENRES).map((g) => g.genre);
}

function extractGenresFromWantToWatch(
  wantToWatch: WantToWatchContent[],
): string[] {
  const genreCount = new Map<string, number>();

  for (const item of wantToWatch) {
    const genres = item.genres
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    for (const genre of genres) {
      genreCount.set(genre, (genreCount.get(genre) ?? 0) + 1);
    }
  }

  const sorted = [...genreCount.entries()].sort((a, b) => b[1] - a[1]);
  return sorted.slice(0, MAX_GENRES).map(([genre]) => genre);
}

function extractGenresFromFavorites(favorites: FavoriteContent[]): string[] {
  const genreCount = new Map<string, number>();

  for (const fav of favorites) {
    const genres = fav.genres
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    for (const genre of genres) {
      genreCount.set(genre, (genreCount.get(genre) ?? 0) + 1);
    }
  }

  const sorted = [...genreCount.entries()].sort((a, b) => b[1] - a[1]);
  return sorted.slice(0, MAX_GENRES).map(([genre]) => genre);
}

function extractCountries(
  favorites: FavoriteContent[],
  wantToWatch: WantToWatchContent[],
): string[] {
  const countryCount = new Map<string, number>();

  const sources: { originCountry: string | null }[] = [
    ...favorites,
    ...wantToWatch,
  ];
  for (const item of sources) {
    if (item.originCountry) {
      const countries = item.originCountry.split(',').map((c) => c.trim());
      for (const country of countries) {
        countryCount.set(country, (countryCount.get(country) ?? 0) + 1);
      }
    }
  }

  const sorted = [...countryCount.entries()].sort((a, b) => b[1] - a[1]);
  return sorted.slice(0, MAX_COUNTRIES).map(([country]) => country);
}

function extractExcludeGenres(
  disliked: FavoriteContent[],
  preferredGenres: string[],
): string[] {
  const genreCount = new Map<string, number>();
  for (const item of disliked) {
    const genres = item.genres
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
    for (const genre of genres) {
      genreCount.set(genre, (genreCount.get(genre) ?? 0) + 1);
    }
  }
  return [...genreCount.entries()]
    .filter(
      ([genre, count]) =>
        count >= MIN_DISLIKE_COUNT && !preferredGenres.includes(genre),
    )
    .map(([genre]) => genre);
}

function extractExcludePersonNames(disliked: FavoriteContent[]): string[] {
  const directorCount = new Map<string, number>();
  for (const item of disliked) {
    if (item.director) {
      directorCount.set(
        item.director,
        (directorCount.get(item.director) ?? 0) + 1,
      );
    }
  }
  return [...directorCount.entries()]
    .filter(([, count]) => count >= MIN_DISLIKE_COUNT)
    .map(([name]) => name);
}

// 한국어명은 TMDB provider_name과 매칭되지 않으므로 매핑에 없는 OTT는 뺀다.
function mapOttNames(subscribedOtts: string[]): string[] {
  return subscribedOtts
    .map((id) => OTT_ID_TO_TMDB_NAME[id] ?? null)
    .filter((name): name is string => name !== null);
}

const ISO_TO_KOREAN: Record<string, string> = {
  KR: '한국',
  US: '미국',
  JP: '일본',
  GB: '영국',
  FR: '프랑스',
  DE: '독일',
  CN: '중국',
  TW: '대만',
  HK: '홍콩',
  IN: '인도',
  ES: '스페인',
  IT: '이탈리아',
  CA: '캐나다',
  AU: '호주',
  TH: '태국',
};

const TMDB_NAME_TO_KOREAN: Record<string, string> = {
  Netflix: '넷플릭스',
  'Disney Plus': '디즈니플러스',
  Watcha: '왓챠',
  wavve: '웨이브',
  'Apple TV Plus': '애플 TV+',
  'Amazon Prime Video': '아마존 프라임',
  Tving: '티빙',
  'Coupang Play': '쿠팡플레이',
};

/** 명시적 요청이 있는 필드에는 선호를 주입하지 않는다(WHERE 필터 합산과 같은 원칙). */
export function enrichQueryWithPreference(
  semanticQuery: string,
  userPref: UserPreference,
  intent: {
    ottProviderNames: string[];
    countries: string[];
    excludeCountries: string[];
  },
): string {
  const additions: string[] = [];

  if (
    intent.ottProviderNames.length === 0 &&
    userPref.ottProviderNames.length > 0
  ) {
    const koreanOtt = userPref.ottProviderNames
      .map((name) => TMDB_NAME_TO_KOREAN[name])
      .filter(Boolean);
    if (koreanOtt.length > 0) {
      additions.push(koreanOtt[0]); // 첫 번째 구독 OTT만 (너무 많으면 임베딩 희석)
    }
  }

  if (
    intent.countries.length === 0 &&
    intent.excludeCountries.length === 0 &&
    userPref.preferredCountries.length > 0
  ) {
    const koreanCountry = ISO_TO_KOREAN[userPref.preferredCountries[0]];
    if (koreanCountry) {
      additions.push(koreanCountry);
    }
  }

  if (additions.length === 0) {
    return semanticQuery;
  }

  return `${additions.join(' ')} ${semanticQuery}`;
}

export function extractUserPreference(
  context: UserContext,
  subscribedOtts: string[],
  intentPersonNames: string[] = [],
): UserPreference {
  let preferredGenres = extractGenresFromStats(context.genreStats);
  if (preferredGenres.length === 0 && context.watchedGenres.length > 0) {
    preferredGenres = extractGenresFromWatchedGenres(context.watchedGenres);
  }
  if (preferredGenres.length === 0 && context.favorites.length > 0) {
    preferredGenres = extractGenresFromFavorites(context.favorites);
  }
  if (preferredGenres.length === 0 && context.wantToWatch.length > 0) {
    preferredGenres = extractGenresFromWantToWatch(context.wantToWatch);
  }

  const preferredCountries = extractCountries(
    context.favorites,
    context.wantToWatch,
  );

  const ottProviderNames = mapOttNames(subscribedOtts);

  const hasData =
    context.genreStats.length > 0 ||
    context.favorites.length > 0 ||
    context.watchedGenres.length > 0 ||
    context.wantToWatch.length > 0 ||
    subscribedOtts.length > 0;

  const excludeGenres = extractExcludeGenres(context.disliked, preferredGenres);
  const excludePersonNames = extractExcludePersonNames(context.disliked).filter(
    (name) => !intentPersonNames.includes(name),
  );

  return {
    preferredGenres,
    preferredCountries,
    ottProviderNames,
    hasData,
    excludeGenres,
    excludePersonNames,
  };
}
