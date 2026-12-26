import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  ManyToOne,
  JoinColumn,
  Index,
  Unique,
} from 'typeorm';
import { Content } from './content.entity';

/**
 * 종료한 박스오피스·트렌딩 수집의 기록. 더 쓰지 않으며, 순위에 오른 적이 있는지를
 * 검색 색인 판정(search-indexable-content.ts)에서만 본다.
 */
@Entity('rankings')
@Index('idx_rankings_source_category', ['source', 'category', 'fetchedAt'])
@Index('idx_rankings_content_source', ['contentId', 'source'])
@Unique('uq_rankings_source_category_rank_target_date', [
  'source',
  'category',
  'rank',
  'targetDate',
])
export class Ranking {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ length: 20 })
  source!: string;

  @Column({ length: 50 })
  category!: string;

  @Column({ type: 'integer' })
  rank!: number;

  @Column({ name: 'target_date', type: 'date' })
  targetDate!: string;

  @Column({ length: 500, nullable: true })
  title?: string;

  @Column({ name: 'poster_url', type: 'varchar', length: 1000, nullable: true })
  posterUrl?: string | null;

  @Column({ name: 'content_id', type: 'integer', nullable: true })
  contentId?: number | null;

  @ManyToOne(() => Content, { nullable: true, eager: false })
  @JoinColumn({ name: 'content_id' })
  content?: Content;

  @Column({ name: 'audience_count', type: 'bigint', nullable: true })
  audienceCount?: number;

  @Column({ name: 'fetched_at', type: 'timestamptz', default: () => 'now()' })
  fetchedAt!: Date;
}
