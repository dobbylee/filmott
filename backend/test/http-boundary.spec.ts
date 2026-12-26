import { PersonCatalogService } from '../src/contents/services/person-catalog.service';
import { ContentDiscoveryService } from '../src/contents/services/content-discovery.service';
import { AdultContentService } from '../src/contents/services/adult-content.service';
import { ContentCatalogService } from '../src/contents/services/content-catalog.service';
import { ContentIndexingService } from '../src/contents/services/content-indexing.service';
import {
  Body,
  Controller,
  INestApplication,
  UnauthorizedException,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { IsString } from 'class-validator';
import { EventEmitter } from 'events';
import { createRequest, createResponse } from 'node-mocks-http';
import type { Request, Response } from 'express';
import { ContentsController } from '../src/contents/contents.controller';
import { Content } from '../src/contents/content.entity';
import { TmdbService } from '../src/integrations/tmdb/tmdb.service';
import { RevalidateService } from '../src/integrations/frontend-cache/revalidate.service';
import { DataSource } from 'typeorm';
import { RelatedContentsController } from '../src/recommendation/related-contents.controller';
import { RelatedContentService } from '../src/recommendation/related-content.service';
import { ReviewsController } from '../src/reviews/reviews.controller';
import { ReviewsService } from '../src/reviews/reviews.service';
import { ReviewCommentsService } from '../src/reviews/review-comments.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { configureApp } from '../src/configure-app';

interface MemoryResponse {
  status: number;
  body: unknown;
}

class ValidationProbeDto {
  @IsString()
  name!: string;
}

@Controller('validation-probe')
class ValidationProbeController {
  @Post()
  create(@Body() dto: ValidationProbeDto) {
    return dto;
  }
}

describe('HTTP boundary smoke', () => {
  let app: INestApplication;
  const contentRepo = {
    findOne: jest.fn(),
    create: jest.fn(),
    save: jest.fn(),
    find: jest.fn(),
    findAndCount: jest.fn(),
    update: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
  const tmdbService = {
    getDetails: jest.fn(),
    searchByType: jest.fn(),
    discoverByFilters: jest.fn(),
    getPersonDetail: jest.fn(),
    getPersonCredits: jest.fn(),
  };
  const revalidateService = {
    revalidatePath: jest.fn(),
    revalidatePaths: jest.fn(),
  };
  const reviewsService = {
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    findMyReview: jest.fn(),
    getLikedReviewIdsByIds: jest.fn(),
    getLikedReviewIds: jest.fn(),
    getRecentReviews: jest.fn(),
    findByContent: jest.fn(),
    findByUser: jest.fn(),
    getContentStats: jest.fn(),
    toggleLike: jest.fn(),
  };
  const reviewCommentsService = {
    create: jest.fn(),
    delete: jest.fn(),
    findByReview: jest.fn(),
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60000, limit: 100 }])],
      controllers: [
        ContentsController,
        RelatedContentsController,
        ReviewsController,
        ValidationProbeController,
      ],
      providers: [
        PersonCatalogService,
        ContentDiscoveryService,
        AdultContentService,
        ContentCatalogService,
        ContentIndexingService,
        { provide: getRepositoryToken(Content), useValue: contentRepo },
        { provide: TmdbService, useValue: tmdbService },
        { provide: RevalidateService, useValue: revalidateService },
        RelatedContentService,
        { provide: DataSource, useValue: { transaction: jest.fn() } },
        { provide: ReviewsService, useValue: reviewsService },
        { provide: ReviewCommentsService, useValue: reviewCommentsService },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn().mockReturnValue('http://localhost:3000'),
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: () => {
          throw new UnauthorizedException();
        },
      })
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  async function requestMemory(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<MemoryResponse> {
    const expressApp = app.getHttpAdapter().getInstance() as {
      handle: (
        req: Request,
        res: Response,
        next: (error?: unknown) => void,
      ) => void;
    };
    const req = createRequest<Request>({
      method,
      url: path,
      originalUrl: path,
      body,
      headers:
        body === undefined ? undefined : { 'content-type': 'application/json' },
    });
    const res = createResponse<Response>({ eventEmitter: EventEmitter });

    return new Promise((resolve, reject) => {
      res.once('end', () => {
        resolve({
          status: res._getStatusCode(),
          body: res._isJSON() ? res._getJSONData() : res._getData(),
        });
      });
      expressApp.handle(req, res, (error?: unknown) => {
        if (error) {
          reject(
            error instanceof Error
              ? error
              : new Error(
                  typeof error === 'string' ? error : 'HTTP adapter error',
                ),
          );
        } else if (!res.headersSent) {
          resolve({
            status: res._getStatusCode(),
            body: res._isJSON() ? res._getJSONData() : res._getData(),
          });
        }
      });
    });
  }

  it('전역 prefix /api 아래에서만 라우트를 제공해야 한다', async () => {
    const withoutPrefix = await requestMemory('POST', '/validation-probe', {
      name: 'filmott',
    });
    expect(withoutPrefix.status).toBe(404);

    const withPrefix = await requestMemory('POST', '/api/validation-probe', {
      name: 'filmott',
    });
    expect(withPrefix.status).toBe(201);
  });

  it('ValidationPipe가 허용되지 않은 body 필드를 거부해야 한다', async () => {
    const response = await requestMemory('POST', '/api/validation-probe', {
      name: 'filmott',
      extra: 'blocked',
    });

    expect(response.status).toBe(400);
  });

  it('인증이 필요한 리뷰 작성 API는 토큰이 없으면 401을 반환해야 한다', async () => {
    const response = await requestMemory('POST', '/api/reviews', {
      contentId: 1,
      rating: 8,
    });

    expect(response.status).toBe(401);
  });

  it('비정상 TMDB ID는 외부 API 호출 전에 거부해야 한다', async () => {
    const response = await requestMemory('GET', '/api/contents/movie/0');

    expect(response.status).toBe(400);

    expect(tmdbService.getDetails).not.toHaveBeenCalled();
    expect(contentRepo.findOne).not.toHaveBeenCalled();
  });

  it('작품 갱신 요청은 저장된 작품만 확인하고 방문자마다 1분에 60회까지 허용해야 한다', async () => {
    contentRepo.findOne.mockResolvedValue(null);
    const refresh = (path: string) => requestMemory('POST', path);
    expect((await refresh('/api/contents/person/1/refresh')).status).toBe(400);
    expect((await refresh('/api/contents/movie/nope/refresh')).status).toBe(
      400,
    );

    // 위의 잘못된 요청 2회도 제한에 센다.
    for (let count = 2; count < 60; count += 1) {
      expect(await refresh('/api/contents/movie/1/refresh')).toEqual({
        status: 204,
        body: '',
      });
    }
    expect((await refresh('/api/contents/movie/1/refresh')).status).toBe(429);

    expect(contentRepo.findOne).toHaveBeenCalledTimes(58);
    expect(tmdbService.getDetails).not.toHaveBeenCalled();
    expect(contentRepo.save).not.toHaveBeenCalled();
  });

  it('관련 작품 limit은 1에서 6 사이의 정수만 허용해야 한다', async () => {
    const outOfRange = await requestMemory(
      'GET',
      '/api/contents/movie/123/related?limit=7',
    );

    expect(outOfRange.status).toBe(400);
  });
});
