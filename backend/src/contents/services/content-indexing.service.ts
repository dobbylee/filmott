import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { Content } from '../content.entity';
import { buildSearchIndexableContentSql } from '../search-indexable-content';

const SITEMAP_CONTENT_LIMIT = 10_000;
const PROVIDER_POPULAR_LIMIT = 60;
const PROVIDER_RECENT_LIMIT = 20;
const PROVIDER_RECENT_DAYS = 365;
// 제공 정보가 오래된 작품은 "구독으로 볼 수 있다"고 소개하지 않는다.
// 봇만 찾는 작품은 30일(CONTENT_DETAIL_READ_REFRESH_MS)이 지난 뒤의 조회에서 갱신되므로,
// 그 조회가 오기 전에 목록에서 빠지지 않도록 일주일을 더 둔다.
// [동기화 주의] 프론트엔드 frontend/src/lib/search-index.ts의 OTT_MAX_AGE_MS와 같아야 한다.
const PROVIDER_MAX_AGE_DAYS = 37;
const GOOGLE_PROVIDER_HIGH_MIN_VOTE_COUNT = 2_000;
const GOOGLE_PROVIDER_MID_MIN_VOTE_COUNT = 1_000;

export const GOOGLE_SITEMAP_COHORTS = [
  'filmott-signal',
  'provider-high',
  'provider-mid',
] as const;

export type GoogleSitemapCohort = (typeof GOOGLE_SITEMAP_COHORTS)[number];

export function isGoogleSitemapCohort(
  value: string,
): value is GoogleSitemapCohort {
  return GOOGLE_SITEMAP_COHORTS.some((cohort) => cohort === value);
}

interface SitemapContentRow {
  tmdbId: number | string;
  contentType: string;
  lastModified: Date | string;
}

export interface ProviderContent {
  tmdbId: number;
  contentType: string;
  title: string;
  posterUrl: string;
  releaseDate: string;
  voteAverage: number;
  genreIds: number[];
}

interface SearchIndexableContentRow {
  id: number | string;
}

@Injectable()
export class ContentIndexingService {
  constructor(
    @InjectRepository(Content)
    private readonly contentRepo: Repository<Content>,
  ) {}

  async isContentSearchIndexable(contentId: number): Promise<boolean> {
    const query = this.contentRepo
      .createQueryBuilder('c')
      .select('c.id', 'id')
      .leftJoin('reviews', 'rv', 'rv.content_id = c.id')
      .leftJoin('rankings', 'rk', 'rk.content_id = c.id');

    this.applySearchIndexableWhere(query);

    const row = await query
      .andWhere('c.id = :contentId', { contentId })
      .limit(1)
      .getRawOne<SearchIndexableContentRow>();

    return row !== undefined;
  }

  private applySearchIndexableWhere(
    query: SelectQueryBuilder<Content>,
  ): SelectQueryBuilder<Content> {
    const { conditions, minVoteCount } = buildSearchIndexableContentSql({
      contentAlias: 'c',
      minVoteCountPlaceholder: ':minVoteCount',
      signalSource: {
        kind: 'joined',
        reviewAlias: 'rv',
        rankingAlias: 'rk',
      },
    });
    const [firstCondition, ...remainingConditions] = conditions;
    query.where(firstCondition);
    for (const condition of remainingConditions) {
      if (condition.includes(':minVoteCount')) {
        query.andWhere(condition, { minVoteCount });
      } else {
        query.andWhere(condition);
      }
    }
    return query;
  }

  /**
   * 사이트맵용: 색인 가치가 높은 대표 콘텐츠를 안정적인 변경일과 함께 반환
   */
  async getSitemapContents(): Promise<
    Array<{ tmdbId: number; contentType: string; lastModified: Date }>
  > {
    const query = this.contentRepo
      .createQueryBuilder('c')
      .select('c.tmdbId', 'tmdbId')
      .addSelect('c.contentType', 'contentType')
      .addSelect(
        'COALESCE(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'lastModified',
      )
      .leftJoin('reviews', 'rv', 'rv.content_id = c.id')
      .leftJoin('rankings', 'rk', 'rk.content_id = c.id');

    this.applySearchIndexableWhere(query);

    const rows = await query
      .groupBy('c.id')
      .orderBy('COUNT(DISTINCT rv.id)', 'DESC')
      .addOrderBy('COUNT(DISTINCT rk.id)', 'DESC')
      .addOrderBy(
        'CASE WHEN c.watch_providers IS NOT NULL THEN 1 ELSE 0 END',
        'DESC',
      )
      .addOrderBy('c.vote_count', 'DESC')
      .addOrderBy(
        'COALESCE(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'DESC',
      )
      .addOrderBy('c.id', 'DESC')
      .limit(SITEMAP_CONTENT_LIMIT)
      .getRawMany<SitemapContentRow>();

    return rows.map((r) => ({
      tmdbId: Number(r.tmdbId),
      contentType: r.contentType,
      lastModified: new Date(r.lastModified),
    }));
  }

  /**
   * OTT 모음 페이지용: 그 OTT에서 구독으로 제공되는 색인 가능한 작품.
   * recent는 최근 1년 개봉·공개작, popular은 전체 기간이며 둘 다 TMDB 평가 수가 많은 순서다.
   */
  async getProviderContents(
    tmdbProviderId: number,
    contentType: 'movie' | 'tv',
  ): Promise<{ recent: ProviderContent[]; popular: ProviderContent[] }> {
    const find = async (
      limit: number,
      recentOnly: boolean,
    ): Promise<ProviderContent[]> => {
      const { predicate, minVoteCount } = buildSearchIndexableContentSql({
        contentAlias: 'c',
        minVoteCountPlaceholder: ':minVoteCount',
        signalSource: { kind: 'exists' },
      });
      const query = this.contentRepo
        .createQueryBuilder('c')
        .select([
          'c.id',
          'c.tmdbId',
          'c.contentType',
          'c.title',
          'c.posterUrl',
          'c.releaseDate',
          'c.voteAverage',
          'c.genres',
        ])
        .where(predicate, { minVoteCount })
        .andWhere('c.contentType = :contentType', { contentType })
        .andWhere(
          "c.watch_providers -> 'flatrate' @> CAST(:provider AS jsonb)",
          { provider: JSON.stringify([{ provider_id: tmdbProviderId }]) },
        )
        .andWhere('c.updated_at > NOW() - make_interval(days => :maxAgeDays)', {
          maxAgeDays: PROVIDER_MAX_AGE_DAYS,
        })
        .andWhere('c.release_date <= CURRENT_DATE');
      if (recentOnly) {
        query.andWhere(
          'c.release_date > CURRENT_DATE - CAST(:recentDays AS int)',
          { recentDays: PROVIDER_RECENT_DAYS },
        );
      }
      const contents = await query
        .orderBy('c.voteCount', 'DESC')
        .addOrderBy('c.id', 'DESC')
        .limit(limit)
        .getMany();

      return contents.map((content) => ({
        tmdbId: content.tmdbId,
        contentType: content.contentType,
        title: content.title,
        posterUrl: content.posterUrl ?? '',
        // date 컬럼은 실제로 'YYYY-MM-DD' 문자열로 온다.
        releaseDate: String(content.releaseDate),
        voteAverage: Number(content.voteAverage ?? 0),
        genreIds: content.genres.map((genre) => genre.id),
      }));
    };

    // 공개 API라 요청 하나가 DB 연결을 둘씩 쓰지 않도록 차례로 읽는다.
    const recent = await find(PROVIDER_RECENT_LIMIT, true);
    const popular = await find(PROVIDER_POPULAR_LIMIT, false);
    return { recent, popular };
  }

  /**
   * Google Search Console 관찰용: 기존 sitemap의 고품질 부분집합을
   * 상호 배타적인 cohort로 반환한다.
   */
  async getGoogleSitemapContents(
    cohort: GoogleSitemapCohort,
  ): Promise<
    Array<{ tmdbId: number; contentType: string; lastModified: Date }>
  > {
    const query = this.contentRepo
      .createQueryBuilder('c')
      .select('c.tmdbId', 'tmdbId')
      .addSelect('c.contentType', 'contentType')
      .addSelect(
        'GREATEST(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'lastModified',
      )
      .leftJoin('reviews', 'rv', 'rv.content_id = c.id')
      .leftJoin('rankings', 'rk', 'rk.content_id = c.id');

    this.applySearchIndexableWhere(query);

    if (cohort === 'filmott-signal') {
      query.andWhere('(rv.id IS NOT NULL OR rk.id IS NOT NULL)');
    } else {
      query
        .andWhere('rv.id IS NULL')
        .andWhere('rk.id IS NULL')
        .andWhere('c.watch_providers IS NOT NULL');

      if (cohort === 'provider-high') {
        query.andWhere('c.vote_count >= :googleProviderHighMinVoteCount', {
          googleProviderHighMinVoteCount: GOOGLE_PROVIDER_HIGH_MIN_VOTE_COUNT,
        });
      } else {
        query
          .andWhere('c.vote_count >= :googleProviderMidMinVoteCount', {
            googleProviderMidMinVoteCount: GOOGLE_PROVIDER_MID_MIN_VOTE_COUNT,
          })
          .andWhere('c.vote_count < :googleProviderHighMinVoteCount', {
            googleProviderHighMinVoteCount: GOOGLE_PROVIDER_HIGH_MIN_VOTE_COUNT,
          });
      }
    }

    const rows = await query
      .groupBy('c.id')
      .orderBy('COUNT(DISTINCT rv.id)', 'DESC')
      .addOrderBy('COUNT(DISTINCT rk.id)', 'DESC')
      .addOrderBy('c.vote_count', 'DESC')
      .addOrderBy(
        'GREATEST(MAX(rv.updated_at), c.updated_at, c.created_at)',
        'DESC',
      )
      .addOrderBy('c.id', 'DESC')
      .limit(SITEMAP_CONTENT_LIMIT)
      .getRawMany<SitemapContentRow>();

    return rows.map((row) => ({
      tmdbId: Number(row.tmdbId),
      contentType: row.contentType,
      lastModified: new Date(row.lastModified),
    }));
  }
}
