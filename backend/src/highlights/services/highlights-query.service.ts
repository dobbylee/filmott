import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { OTT_PROVIDERS } from '../../common/ott-providers';
import { Content } from '../../contents/content.entity';
import {
  HIGHLIGHT_SERVICES,
  UPCOMING_LIST_KEY,
  popularListKey,
  toKoreanDate,
} from '../highlights.constants';
import { StreamingHighlight } from '../streaming-highlight.entity';

/** 수집이 오래 멈추면 "지금 인기"가 거짓이 되므로 숨긴다. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type HighlightContent = Pick<
  Content,
  | 'id'
  | 'tmdbId'
  | 'contentType'
  | 'title'
  | 'posterUrl'
  | 'releaseDate'
  | 'voteAverage'
  | 'genres'
>;

export interface HighlightsResponse {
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

const serviceName = (id: string): string =>
  OTT_PROVIDERS.find((provider) => provider.id === id)?.name ?? id;

const toCard = (content: Content): HighlightContent => ({
  id: content.id,
  tmdbId: content.tmdbId,
  contentType: content.contentType,
  title: content.title,
  posterUrl: content.posterUrl,
  releaseDate: content.releaseDate,
  voteAverage: content.voteAverage,
  genres: content.genres,
});

@Injectable()
export class HighlightsQueryService {
  constructor(
    @InjectRepository(StreamingHighlight)
    private readonly highlightRepo: Repository<StreamingHighlight>,
  ) {}

  async getHighlights(): Promise<HighlightsResponse> {
    const rows = await this.highlightRepo.find({
      where: {
        fetchedAt: MoreThan(new Date(Date.now() - MAX_AGE_MS)),
        content: { adult: false },
      },
      relations: ['content'],
      order: { position: 'ASC' },
    });
    const listOf = (key: string) =>
      rows.filter(({ listKey }) => listKey === key);
    const today = toKoreanDate(new Date());

    return {
      popular: HIGHLIGHT_SERVICES.map(({ ottId }) => {
        const series = listOf(popularListKey(ottId, 'tv'));
        const movies = listOf(popularListKey(ottId, 'movie'));
        // 한쪽으로 몰리지 않게 시리즈와 영화를 번갈아 놓는다.
        const contents = Array.from(
          { length: Math.max(series.length, movies.length) },
          (_, i) => [series[i], movies[i]],
        )
          .flat()
          .filter((row) => row !== undefined)
          .map(({ content }) => toCard(content));
        return { service: { id: ottId, name: serviceName(ottId) }, contents };
      }).filter(({ contents }) => contents.length > 0),
      upcoming: listOf(UPCOMING_LIST_KEY).flatMap((row) =>
        row.releaseDate !== null && row.releaseDate >= today
          ? [
              {
                serviceName: serviceName(row.service),
                releaseDate: row.releaseDate,
                season: row.season,
                content: toCard(row.content),
              },
            ]
          : [],
      ),
    };
  }
}
