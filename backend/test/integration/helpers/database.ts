import path from 'path';
import { DataSource, type DataSourceOptions } from 'typeorm';
import type { TypeOrmModuleOptions } from '@nestjs/typeorm';
import { User } from '../../../src/users/user.entity';
import { RefreshToken } from '../../../src/auth/entities/refresh-token.entity';
import { Content } from '../../../src/contents/content.entity';
import { Ranking } from '../../../src/contents/ranking.entity';
import { StreamingHighlight } from '../../../src/highlights/streaming-highlight.entity';
import { Watchlist } from '../../../src/watchlist/watchlist.entity';
import { Review } from '../../../src/reviews/review.entity';
import { ReviewLike } from '../../../src/reviews/review-like.entity';
import { ReviewComment } from '../../../src/reviews/review-comment.entity';
import { ContentMetadata } from '../../../src/recommendation/content-metadata.entity';

export interface IntegrationDatabaseConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}

const REQUIRED_INTEGRATION_DATABASE_ENV_NAMES = [
  'TEST_DB_NAME',
  'TEST_DB_USERNAME',
  'TEST_DB_PASSWORD',
] as const;

export const INTEGRATION_ENTITIES = [
  User,
  RefreshToken,
  Content,
  Ranking,
  StreamingHighlight,
  Watchlist,
  Review,
  ReviewLike,
  ReviewComment,
  ContentMetadata,
];

function readRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} 환경변수가 필요합니다.`);
  }
  return value;
}

export function getIntegrationDatabaseConfig(): IntegrationDatabaseConfig {
  const database = readRequiredEnv('TEST_DB_NAME');
  assertSafeTestDatabase(database);

  return {
    host: process.env.TEST_DB_HOST ?? '127.0.0.1',
    port: Number(process.env.TEST_DB_PORT ?? '5432'),
    username: readRequiredEnv('TEST_DB_USERNAME'),
    password: readRequiredEnv('TEST_DB_PASSWORD'),
    database,
  };
}

export function hasIntegrationDatabaseConfig(): boolean {
  return REQUIRED_INTEGRATION_DATABASE_ENV_NAMES.every((name) =>
    Boolean(process.env[name]),
  );
}

export function assertIntegrationDatabaseConfig(allowMissing = false): void {
  const missingNames = REQUIRED_INTEGRATION_DATABASE_ENV_NAMES.filter(
    (name) => !process.env[name],
  );

  if (
    allowMissing &&
    missingNames.length === REQUIRED_INTEGRATION_DATABASE_ENV_NAMES.length
  ) {
    return;
  }

  if (missingNames.length > 0) {
    throw new Error(
      `통합 테스트 DB 환경변수가 필요합니다: ${missingNames.join(', ')}`,
    );
  }

  getIntegrationDatabaseConfig();
}

export function createIntegrationTypeOrmOptions(): TypeOrmModuleOptions {
  return {
    ...createIntegrationDataSourceOptions(),
    autoLoadEntities: false,
    migrationsRun: true,
    retryAttempts: 0,
  };
}

export function createIntegrationDataSourceOptions(): DataSourceOptions {
  const config = getIntegrationDatabaseConfig();

  return {
    type: 'postgres',
    ...config,
    entities: INTEGRATION_ENTITIES,
    migrations: [path.join(__dirname, '../../../src/migrations/*{.ts,.js}')],
    synchronize: false,
    migrationsRun: false,
    logging: false,
    extra: {
      options: '-c timezone=Asia/Seoul',
      max: 5,
    },
  };
}

export async function createIntegrationDataSource(): Promise<DataSource> {
  const dataSource = new DataSource(createIntegrationDataSourceOptions());
  await dataSource.initialize();
  await dataSource.runMigrations();
  return dataSource;
}

export async function resetIntegrationDatabase(
  dataSource: DataSource,
): Promise<void> {
  const database = dataSource.options.database;
  if (typeof database !== 'string') {
    throw new Error('테스트 DB 이름을 확인할 수 없습니다.');
  }
  assertSafeTestDatabase(database);

  const tablePaths = [
    ...new Set(
      dataSource.entityMetadatas.map((metadata) =>
        [metadata.schema, metadata.tableName]
          .filter((part): part is string => Boolean(part))
          .map((part) => dataSource.driver.escape(part))
          .join('.'),
      ),
    ),
  ];
  if (tablePaths.length === 0) {
    throw new Error('초기화할 통합 테스트 테이블이 없습니다.');
  }

  await dataSource.query(
    `TRUNCATE TABLE ${tablePaths.join(', ')} RESTART IDENTITY`,
  );
}

function assertSafeTestDatabase(database: string): void {
  if (!/(test|integration)/i.test(database)) {
    throw new Error(
      `통합 테스트 DB 이름에는 test 또는 integration이 포함되어야 합니다: ${database}`,
    );
  }
}
