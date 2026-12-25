import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from 'typeorm';
import { Content } from '../contents/content.entity';

/** 홈에 보여줄 OTT 인기작·공개 예정작의 현재 목록. 이력 없이 목록 단위로 교체한다. */
@Entity('streaming_highlights')
@Unique('uq_streaming_highlights_list_position', ['listKey', 'position'])
@Index('idx_streaming_highlights_content_id', ['contentId'])
export class StreamingHighlight {
  @PrimaryGeneratedColumn()
  id!: number;

  /** `popular:{OTT}:{movie|tv}` 또는 `upcoming` */
  @Column({ name: 'list_key', length: 40 })
  listKey!: string;

  @Column({ type: 'integer' })
  position!: number;

  /** common/ott-providers.ts의 id */
  @Column({ length: 20 })
  service!: string;

  @Column({ name: 'content_id', type: 'integer' })
  contentId!: number;

  @ManyToOne(() => Content, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'content_id' })
  content!: Content;

  /** 공개 예정일(한국 날짜). 인기작은 null */
  @Column({ name: 'release_date', type: 'date', nullable: true })
  releaseDate!: string | null;

  /** 새 시즌이면 시즌 번호 */
  @Column({ type: 'integer', nullable: true })
  season!: number | null;

  @Column({ name: 'fetched_at', type: 'timestamptz', default: () => 'now()' })
  fetchedAt!: Date;
}
