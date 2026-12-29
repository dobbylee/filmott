import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ContentMetadataService } from './content-metadata.service';
import type { SimilarContent } from './recommendation.types';
import {
  FILTER_RELAXATION_SEQUENCE,
  type ContentSearchFilters,
  type RelaxableFilterKey,
} from './recommendation-search.types';

interface FilteredRow {
  content_id: number;
  tmdb_id: number;
  content_type: string;
  title: string;
  poster_url: string | null;
  genres: { id: number; name: string }[];
  vote_average: number;
  vote_count: number;
  overview: string | null;
  director: string | null;
  origin_country: string | null;
  description: string | null;
  priority: number;
  score: number;
}

const SCORE_WEIGHTS = {
  VECTOR_DEFAULT: 0.7,
  POPULARITY_DEFAULT: 0.3,
} as const;

const MINIMUM_FILTERED_RESULTS = 5;
const CHAT_QUERY_STATEMENT_TIMEOUT_MS = 5_000;

@Injectable()
export class RecommendationSearchService {
  private readonly logger = new Logger(RecommendationSearchService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly metadataService: ContentMetadataService,
  ) {}

  async searchWithFilters(
    queryText: string,
    limit: number,
    excludeTmdbIds: number[],
    filters: ContentSearchFilters,
    precomputedEmbedding?: number[],
    signal?: AbortSignal,
  ): Promise<SimilarContent[]> {
    if (signal?.aborted) return [];
    const signalArgs: [] | [AbortSignal] = signal ? [signal] : [];
    let embedding: number[] | null = precomputedEmbedding ?? null;
    if (!embedding) {
      try {
        embedding = await this.metadataService.generateEmbedding(
          queryText,
          ...signalArgs,
        );
      } catch (error) {
        if (signal?.aborted) return [];
        this.logger.warn(
          `임베딩 생성 실패, 벡터 유사도 없이 검색 진행: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const embeddingStr = embedding ? `[${embedding.join(',')}]` : null;
    const excludeIds = excludeTmdbIds.length > 0 ? excludeTmdbIds : [-1];

    const hasFilters = this.hasActiveFilters(filters);
    const relaxableFilterKeys =
      filters.relaxableFilterKeys ?? FILTER_RELAXATION_SEQUENCE;
    const executableFilters = this.toExecutableFilters(filters);

    let results = await this.executeFilteredSearch(
      embeddingStr,
      limit,
      excludeIds,
      executableFilters,
    );
    if (signal?.aborted) return [];

    // contentType, dateRange, 제외 필터는 완화하지 않아 사용자 의도를 보존한다.
    if (
      results.length < MINIMUM_FILTERED_RESULTS &&
      hasFilters &&
      relaxableFilterKeys.length > 0
    ) {
      let relaxedFilters: ContentSearchFilters = { ...executableFilters };

      for (const filterKey of FILTER_RELAXATION_SEQUENCE) {
        if (signal?.aborted) return [];
        if (results.length >= MINIMUM_FILTERED_RESULTS) break;
        if (!relaxableFilterKeys.includes(filterKey)) continue;
        if (!this.hasRelaxableValue(relaxedFilters, filterKey)) continue;

        relaxedFilters = this.removeRelaxableFilter(relaxedFilters, filterKey);
        results = await this.executeFilteredSearch(
          embeddingStr,
          limit,
          excludeIds,
          relaxedFilters,
        );
        if (signal?.aborted) return [];
      }
    }

    return results;
  }

  private hasActiveFilters(filters: ContentSearchFilters): boolean {
    return (
      (filters.ottProviderNames?.length ?? 0) > 0 ||
      (filters.countries?.length ?? 0) > 0 ||
      (filters.excludeCountries?.length ?? 0) > 0 ||
      (filters.personNames?.length ?? 0) > 0 ||
      (filters.genres?.length ?? 0) > 0 ||
      (filters.excludeGenres?.length ?? 0) > 0 ||
      (filters.excludePersonNames?.length ?? 0) > 0 ||
      !!(filters.dateRange?.from || filters.dateRange?.to) ||
      filters.contentType !== undefined
    );
  }

  private toExecutableFilters(
    filters: ContentSearchFilters,
  ): ContentSearchFilters {
    const executableFilters: ContentSearchFilters = { ...filters };
    delete executableFilters.relaxableFilterKeys;
    return executableFilters;
  }

  private hasRelaxableValue(
    filters: ContentSearchFilters,
    filterKey: RelaxableFilterKey,
  ): boolean {
    return (filters[filterKey]?.length ?? 0) > 0;
  }

  private removeRelaxableFilter(
    filters: ContentSearchFilters,
    filterKey: RelaxableFilterKey,
  ): ContentSearchFilters {
    const relaxedFilters: ContentSearchFilters = { ...filters };
    delete relaxedFilters[filterKey];
    return relaxedFilters;
  }

  private async executeFilteredSearch(
    embeddingStr: string | null,
    limit: number,
    excludeIds: number[],
    filters: ContentSearchFilters,
  ): Promise<SimilarContent[]> {
    const conditions: string[] = [];
    const params: (string | number | number[] | string[])[] = [excludeIds];
    let paramIndex = 2;

    let embeddingParamIndex: number | null = null;
    if (embeddingStr) {
      params.push(embeddingStr);
      embeddingParamIndex = paramIndex;
      paramIndex++;
    }

    if (filters.ottProviderNames?.length) {
      conditions.push(
        `AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.watch_providers->'flatrate') AS p WHERE p->>'provider_name' = ANY($${paramIndex}::text[]))`,
      );
      params.push(filters.ottProviderNames);
      paramIndex++;
    }

    // origin_country는 'KR, US' 같은 문자열이라 국가 코드 경계까지 맞춘다.
    if (filters.countries?.length) {
      const countryConditions = filters.countries.map(() => {
        const idx = paramIndex;
        paramIndex++;
        return `(c.origin_country = $${idx} OR c.origin_country LIKE $${idx} || ', %' OR c.origin_country LIKE '%, ' || $${idx} OR c.origin_country LIKE '%, ' || $${idx} || ', %')`;
      });
      conditions.push(`AND (${countryConditions.join(' OR ')})`);
      filters.countries.forEach((country) => params.push(country));
    }

    if (filters.excludeCountries?.length) {
      const excludeConditions = filters.excludeCountries.map(() => {
        const idx = paramIndex;
        paramIndex++;
        return `(c.origin_country = $${idx} OR c.origin_country LIKE $${idx} || ', %' OR c.origin_country LIKE '%, ' || $${idx} OR c.origin_country LIKE '%, ' || $${idx} || ', %')`;
      });
      conditions.push(`AND NOT (${excludeConditions.join(' OR ')})`);
      filters.excludeCountries.forEach((country) => params.push(country));
    }

    if (filters.personNames?.length) {
      const personConditions = filters.personNames.flatMap(() => {
        const idx = paramIndex;
        const directorCond = `c.director LIKE $${idx}`;
        const creditsCond = `EXISTS (SELECT 1 FROM jsonb_array_elements(c.credits) AS cr WHERE cr->>'name' LIKE $${idx} OR cr->>'character' LIKE $${idx})`;
        paramIndex++;
        return [directorCond, creditsCond];
      });
      conditions.push(`AND (${personConditions.join(' OR ')})`);
      filters.personNames.forEach((name) => params.push(`%${name}%`));
    }

    if (filters.contentType) {
      conditions.push(`AND c.content_type = $${paramIndex}`);
      params.push(filters.contentType);
      paramIndex++;
    }

    if (filters.dateRange) {
      if (filters.dateRange.from) {
        conditions.push(`AND c.release_date >= $${paramIndex}`);
        params.push(filters.dateRange.from);
        paramIndex++;
      }
      if (filters.dateRange.to) {
        conditions.push(`AND c.release_date <= $${paramIndex}`);
        params.push(filters.dateRange.to);
        paramIndex++;
      }
    }

    if (filters.genres?.length) {
      conditions.push(
        `AND EXISTS (SELECT 1 FROM jsonb_array_elements(c.genres) AS g WHERE g->>'name' = ANY($${paramIndex}::text[]))`,
      );
      params.push(filters.genres);
      paramIndex++;
    }

    if (filters.excludeGenres?.length) {
      conditions.push(
        `AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(c.genres) AS g WHERE g->>'name' = ANY($${paramIndex}::text[]))`,
      );
      params.push(filters.excludeGenres);
      paramIndex++;
    }

    if (filters.excludePersonNames?.length) {
      const excludePersonConditions = filters.excludePersonNames.map(() => {
        const idx = paramIndex;
        paramIndex++;
        return `c.director LIKE $${idx}`;
      });
      conditions.push(`AND NOT (${excludePersonConditions.join(' OR ')})`);
      filters.excludePersonNames.forEach((name) => params.push(`%${name}%`));
    }

    params.push(limit);
    const limitParam = `$${paramIndex}`;

    const dynamicConditions = conditions.join('\n       ');

    const buildEmbeddingScore = (embIdx: number): string => {
      return `(1 - (cm.embedding <=> $${embIdx}::vector)) * ${SCORE_WEIGHTS.VECTOR_DEFAULT} + LEAST(LN(GREATEST(c.vote_count, 1) + 1) / 10.0, ${SCORE_WEIGHTS.POPULARITY_DEFAULT})`;
    };

    const popularityOnlyScore = `LEAST(LN(GREATEST(c.vote_count, 1) + 1) / 10.0, ${SCORE_WEIGHTS.POPULARITY_DEFAULT})`;

    // 1순위 metadata가 있는 작품, 2순위 저장만 된 작품. 둘 다 한국에서 볼 수 있거나 한국 작품이어야 한다.
    const query = `
SELECT * FROM (
  -- 1순위: content_metadata 기준 (임베딩 있는 9,633건)
  (SELECT cm.content_id, c.tmdb_id, c.content_type, c.title, c.poster_url,
          c.genres, c.vote_average, c.vote_count, c.overview,
          c.director, c.origin_country,
          cm.description, 1 AS priority,
          ${
            embeddingParamIndex !== null
              ? buildEmbeddingScore(embeddingParamIndex)
              : popularityOnlyScore
          } AS score
   FROM content_metadata cm
   JOIN contents c ON c.id = cm.content_id
   WHERE c.tmdb_id != ALL($1::int[])
     AND (c.adult IS NOT TRUE)
     AND c.poster_url IS NOT NULL
     AND (c.origin_country LIKE '%KR%' OR c.watch_providers IS NOT NULL)
     ${dynamicConditions}
   ORDER BY score DESC
   LIMIT ${limitParam})

  UNION ALL

  -- 2순위: 상세 캐시에는 있지만 임베딩이 없는 콘텐츠
  (SELECT c.id AS content_id, c.tmdb_id, c.content_type, c.title, c.poster_url,
          c.genres, c.vote_average, c.vote_count, c.overview,
          c.director, c.origin_country,
          NULL::text AS description, 2 AS priority,
          ${popularityOnlyScore} AS score
   FROM contents c
   WHERE c.tmdb_id != ALL($1::int[])
     AND (c.adult IS NOT TRUE)
     AND c.poster_url IS NOT NULL
     AND (c.origin_country LIKE '%KR%' OR c.watch_providers IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM content_metadata cm2 WHERE cm2.content_id = c.id)
     ${dynamicConditions}
   ORDER BY score DESC, c.vote_count DESC
   LIMIT ${limitParam})
) combined
ORDER BY priority, score DESC
LIMIT ${limitParam}`;

    const rows = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT set_config('statement_timeout', $1, true)`, [
        `${CHAT_QUERY_STATEMENT_TIMEOUT_MS}ms`,
      ]);
      const result: unknown = await manager.query(query, params);
      return result as FilteredRow[];
    });

    return rows.map((row) => ({
      contentId: row.content_id,
      tmdbId: row.tmdb_id,
      contentType: row.content_type,
      title: row.title,
      posterUrl: row.poster_url,
      genres: row.genres || [],
      voteAverage: Number(row.vote_average) || 0,
      description: row.description || row.overview || '',
      similarity: Number(row.score) || 0,
      director: row.director,
      originCountry: row.origin_country,
      overview: row.overview,
    }));
  }

  async searchSimilar(
    queryText: string,
    limit: number,
    excludeTmdbIds: number[],
    precomputedEmbedding?: number[],
    signal?: AbortSignal,
  ): Promise<SimilarContent[]> {
    if (!this.metadataService.isEmbeddingAvailable() || signal?.aborted)
      return [];
    const signalArgs: [] | [AbortSignal] = signal ? [signal] : [];

    const embedding =
      precomputedEmbedding ??
      (await this.metadataService.generateEmbedding(queryText, ...signalArgs));
    if (signal?.aborted) return [];
    const embeddingStr = `[${embedding.join(',')}]`;
    const excludeIds = excludeTmdbIds.length > 0 ? excludeTmdbIds : [-1];

    const results = await this.executeSearch(embeddingStr, limit, excludeIds);
    if (signal?.aborted) return [];
    return results;
  }

  private async executeSearch(
    embeddingStr: string,
    limit: number,
    excludeIds: number[],
  ): Promise<SimilarContent[]> {
    const params: (string | number | number[])[] = [
      embeddingStr,
      excludeIds,
      limit,
    ];

    type SimilarContentRow = {
      content_id: number;
      description: string;
      tmdb_id: number;
      content_type: string;
      title: string;
      poster_url: string | null;
      genres: { id: number; name: string }[];
      vote_average: number;
      similarity: number;
      director: string | null;
      origin_country: string | null;
    };
    const query = `SELECT cm.content_id, cm.description,
              c.tmdb_id, c.content_type, c.title, c.poster_url, c.genres, c.vote_average,
              c.director, c.origin_country, c.vote_count,
              1 - (cm.embedding <=> $1::vector) AS similarity,
              (1 - (cm.embedding <=> $1::vector)) * 0.7 + LEAST(LN(GREATEST(c.vote_count, 1) + 1) / 10.0, 0.3) AS weighted_score
       FROM content_metadata cm
       JOIN contents c ON c.id = cm.content_id
       WHERE c.tmdb_id != ALL($2::int[])
       AND (c.adult IS NOT TRUE)
       AND (c.watch_providers IS NOT NULL OR c.origin_country LIKE '%KR%')
       ORDER BY weighted_score DESC
       LIMIT $3`;
    const rows = await this.dataSource.transaction(async (manager) => {
      await manager.query(`SELECT set_config('statement_timeout', $1, true)`, [
        `${CHAT_QUERY_STATEMENT_TIMEOUT_MS}ms`,
      ]);
      const result: unknown = await manager.query(query, params);
      return result as SimilarContentRow[];
    });

    return rows.map((row) => ({
      contentId: row.content_id,
      tmdbId: row.tmdb_id,
      contentType: row.content_type,
      title: row.title,
      posterUrl: row.poster_url,
      genres: row.genres || [],
      voteAverage: Number(row.vote_average) || 0,
      description: row.description,
      similarity: Number(row.similarity) || 0,
      director: row.director,
      originCountry: row.origin_country,
      overview: null,
    }));
  }
}
