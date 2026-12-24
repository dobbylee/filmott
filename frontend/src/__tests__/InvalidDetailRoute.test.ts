import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
  useRouter: vi.fn(),
  usePathname: vi.fn(),
  useSearchParams: vi.fn(),
}));

import ContentDetailPage from '@/app/contents/[type]/[tmdbId]/page';
import PersonPage from '@/app/person/[personId]/page';

const pages = [
  [
    '작품',
    () =>
      ContentDetailPage({
        params: Promise.resolve({ type: 'foo', tmdbId: '1' }),
      }),
  ],
  [
    '인물',
    () => PersonPage({ params: Promise.resolve({ personId: 'abc' }) }),
  ],
] as const;

describe.each(pages)('%s 상세의 조회 실패', (_name, render) => {
  afterEach(() => vi.unstubAllGlobals());

  const respond = (status: number) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ message: 'fixture' }, { status })),
    );

  it.each([400, 404])('%s는 404 화면으로 처리해야 한다', async (status) => {
    respond(status);
    await expect(render()).rejects.toThrow('NOT_FOUND');
  });

  it('504는 404로 숨기지 않아야 한다', async () => {
    respond(504);
    await expect(render()).rejects.toMatchObject({ status: 504 });
  });
});
