import { createServer } from 'node:http';

const host = '127.0.0.1';
const port = Number(process.env.E2E_FIXTURE_BACKEND_PORT ?? 3201);
const now = '2026-05-01T00:00:00.000Z';

const user = {
  id: 1,
  nickname: 'e2e-user',
  email: 'e2e@example.com',
  role: 'user',
  status: 'active',
  subscribedOtts: [],
};

const content = {
  id: 1,
  tmdbId: 496243,
  contentType: 'movie',
  title: 'Fixture 영화',
  originalTitle: 'Fixture Movie',
  overview: 'Playwright가 사용하는 결정적 fixture 작품입니다.',
  releaseDate: '2026-05-01',
  voteAverage: 8.4,
  genres: [{ id: 18, name: '드라마' }],
  runtime: 120,
  adult: false,
  searchIndexable: true,
  director: 'Fixture 감독',
  watchProviders: null,
  credits: [],
  createdAt: now,
  updatedAt: now,
};

const relatedContent = {
  ...content,
  id: 2,
  tmdbId: 27205,
  title: 'Fixture 관련 영화',
  originalTitle: 'Fixture Related Movie',
  overview: '관련 작품 카드 이동을 검증하는 fixture입니다.',
};

const recentReview = {
  id: 10,
  userId: user.id,
  contentId: content.id,
  rating: 8,
  comment: '결정적 fixture 리뷰',
  likesCount: 0,
  commentsCount: 0,
  createdAt: now,
  updatedAt: now,
  user,
  content,
};

function setCorsHeaders(request, response) {
  const origin = request.headers.origin;
  if (origin) {
    response.setHeader('Access-Control-Allow-Origin', origin);
    response.setHeader('Vary', 'Origin');
  }
  response.setHeader('Access-Control-Allow-Credentials', 'true');
  response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  response.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
}

function sendJson(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

const server = createServer((request, response) => {
  setCorsHeaders(request, response);

  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return;
  }

  const url = new URL(request.url ?? '/', `http://${host}:${port}`);

  if (url.pathname === '/health') {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/users/me') {
    sendJson(response, 200, user);
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/users/1/profile') {
    sendJson(response, 200, {
      id: user.id,
      nickname: user.nickname,
      profileImage: null,
      createdAt: now,
      reviewCount: 1,
      watchedCount: 0,
      wantToWatchCount: 0,
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/reviews/user/1') {
    sendJson(response, 200, {
      data: [recentReview],
      total: 1,
      page: 1,
      totalPages: 1,
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/highlights') {
    const content = (id, title, contentType) => ({
      id,
      tmdbId: 800000 + id,
      contentType,
      title,
      posterUrl: null,
      releaseDate: '2026-01-01',
      voteAverage: 8,
      genres: [],
    });
    sendJson(response, 200, {
      popular: [
        {
          service: { id: 'netflix', name: '넷플릭스' },
          contents: [content(1, 'Fixture 넷플릭스 인기작', 'tv')],
        },
        {
          service: { id: 'disney_plus', name: '디즈니+' },
          contents: [content(2, 'Fixture 디즈니 인기작', 'movie')],
        },
      ],
      upcoming: [
        {
          serviceName: '넷플릭스',
          releaseDate: '2027-01-05',
          season: 3,
          content: content(3, 'Fixture 예정작', 'tv'),
        },
      ],
    });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/reviews/recent') {
    sendJson(response, 200, [recentReview]);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/contents/providers/netflix/movie'
  ) {
    const item = (tmdbId, title) => ({
      tmdbId,
      contentType: 'movie',
      title,
      posterUrl: 'https://image.tmdb.org/t/p/w500/fixture.jpg',
      releaseDate: '2026-05-01',
      voteAverage: 8.4,
      genreIds: [18],
    });
    sendJson(response, 200, {
      recent: [item(496243, 'Fixture 영화')],
      popular: Array.from({ length: 40 }, (_, index) =>
        item(700000 + index, `Fixture 인기작 ${index + 1}`),
      ),
    });
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/contents/movie/496243'
  ) {
    sendJson(response, 200, content);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/contents/movie/27205'
  ) {
    sendJson(response, 200, relatedContent);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/contents/movie/496243/related'
  ) {
    sendJson(response, 200, [
      {
        tmdbId: relatedContent.tmdbId,
        contentType: relatedContent.contentType,
        title: relatedContent.title,
        posterUrl: null,
        releaseDate: relatedContent.releaseDate,
        voteAverage: relatedContent.voteAverage,
      },
      {
        tmdbId: 27206,
        contentType: 'movie',
        title: 'Fixture 연관 영화 2',
        posterUrl: null,
        releaseDate: '2014-11-05',
        voteAverage: 8.1,
      },
      {
        tmdbId: 27207,
        contentType: 'tv',
        title: 'Fixture 연관 시리즈 3',
        posterUrl: null,
        releaseDate: '2016-07-15',
        voteAverage: 7.9,
      },
    ]);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/contents/movie/27205/related'
  ) {
    sendJson(response, 200, []);
    return;
  }

  if (
    request.method === 'GET' &&
    (url.pathname === '/api/reviews/1/stats' ||
      url.pathname === '/api/reviews/2/stats')
  ) {
    sendJson(response, 200, { averageRating: null, reviewCount: 0 });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/reviews') {
    sendJson(response, 200, { data: [], total: 0, page: 1, totalPages: 0 });
    return;
  }

  if (request.method === 'GET' && url.pathname === '/api/reviews/my') {
    sendJson(response, 200, null);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/reviews/liked-ids'
  ) {
    sendJson(response, 200, []);
    return;
  }

  if (
    request.method === 'GET' &&
    url.pathname === '/api/watchlist/me/status'
  ) {
    sendJson(response, 200, {
      status: 'watched',
      watchlistId: 100,
      watchedAt: '2026-05-01',
    });
    return;
  }

  if (
    request.method === 'POST' &&
    /^\/api\/contents\/movie\/\d+\/refresh$/.test(url.pathname)
  ) {
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === 'POST' && url.pathname === '/api/reviews') {
    request.resume();
    request.on('end', () => {
      sendJson(response, 201, {
        id: 900,
        contentId: content.id,
        rating: 8,
        comment: '브라우저 e2e 리뷰',
        likesCount: 0,
        createdAt: now,
        updatedAt: now,
      });
    });
    return;
  }

  sendJson(response, 404, { message: 'Fixture route not found' });
});

server.listen(port, host);

function shutdown() {
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
