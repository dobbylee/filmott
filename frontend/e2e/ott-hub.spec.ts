import { expect, test } from '@playwright/test';

test('홈에서 OTT 모음으로 이동해 작품 상세를 열어야 한다', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: '넷플릭스 영화' }).click();

  await expect(page).toHaveURL(/\/ott\/netflix\/movie$/);
  await expect(
    page.getByRole('heading', { level: 1, name: '넷플릭스 영화' }),
  ).toBeVisible();
  await expect(page).toHaveTitle(
    '넷플릭스 영화 인기작과 최근 1년 화제작 | filmott',
  );
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    'https://filmott.kr/ott/netflix/movie',
  );

  await page.getByRole('link', { name: /Fixture 영화/ }).click();
  await expect(page).toHaveURL(/\/contents\/movie\/496243$/);
  await expect(page).toHaveTitle('Fixture 영화 (2026) 정보 | filmott');
});

test('OTT 모음을 보기만 해서는 작품 상세를 미리 불러오지 않아야 한다', async ({
  page,
}) => {
  const contentRequests: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/contents/')) contentRequests.push(pathname);
  });

  await page.goto('/ott/netflix/movie');
  await page
    .getByRole('link', { name: /Fixture 인기작 10/ })
    .scrollIntoViewIfNeeded();
  // 헤더 링크의 prefetch가 끝날 때까지 기다린 뒤에 확인한다.
  await page.waitForLoadState('networkidle');
  expect(contentRequests).toEqual([]);
});

test('지원하지 않는 OTT 주소는 404여야 한다', async ({ page }) => {
  const response = await page.goto('/ott/unknown/movie');
  expect(response?.status()).toBe(404);
});
