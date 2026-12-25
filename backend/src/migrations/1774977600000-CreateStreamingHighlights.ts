import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateStreamingHighlights1774977600000 implements MigrationInterface {
  name = 'CreateStreamingHighlights1774977600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "streaming_highlights" (
        "id" SERIAL PRIMARY KEY,
        "list_key" VARCHAR(40) NOT NULL,
        "position" INTEGER NOT NULL,
        "service" VARCHAR(20) NOT NULL,
        "content_id" INTEGER NOT NULL REFERENCES "contents"("id") ON DELETE CASCADE,
        "release_date" DATE,
        "season" INTEGER,
        "fetched_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT "uq_streaming_highlights_list_position" UNIQUE ("list_key", "position")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "idx_streaming_highlights_content_id" ON "streaming_highlights" ("content_id")`,
    );
  }

  // 매일 다시 받는 목록이라 지워도 다음 수집에서 복구된다.
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "streaming_highlights"`);
  }
}
