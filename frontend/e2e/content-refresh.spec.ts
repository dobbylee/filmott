import { expect, test } from '@playwright/test';

test('오래된 작품의 갱신은 실제로 연 작품만 화면이 뜬 뒤 한 번 요청해야 한다', async ({
  page,
}) => {
  const refreshes: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'POST' && pathname.endsWith('/refresh')) {
      refreshes.push(pathname);
    }
  });

  await page.goto('/contents/movie/496243');
  await expect.poll(() => refreshes).toEqual([
    '/api/contents/movie/496243/refresh',
  ]);

  // 화면에 보이는 링크는 미리 받아 두지만 그것만으로 갱신을 요청하지 않는다.
  const relatedLink = page.getByRole('link', { name: /Fixture 관련 영화/ }).first();
  await relatedLink.scrollIntoViewIfNeeded();
  await relatedLink.hover();
  await page.waitForLoadState('networkidle');
  expect(refreshes).toHaveLength(1);

  await relatedLink.click();
  await expect(
    page.getByRole('heading', { name: 'Fixture 관련 영화' }),
  ).toBeVisible();
  await expect.poll(() => refreshes).toEqual([
    '/api/contents/movie/496243/refresh',
    '/api/contents/movie/27205/refresh',
  ]);
});
