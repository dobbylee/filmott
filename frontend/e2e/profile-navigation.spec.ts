import { expect, test } from '@playwright/test';

test('최근 리뷰를 보기만 해서는 프로필을 미리 불러오지 않고, 누르면 내 프로필이 열려야 한다', async ({
  page,
}) => {
  const profileRequests: string[] = [];
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/profile\/\d+$/.test(pathname)) profileRequests.push(pathname);
  });

  await page.goto('/');
  const nickname = page.locator('main a[href="/profile/1"]').last();
  await nickname.scrollIntoViewIfNeeded();
  // 헤더의 다른 링크는 미리 불러오므로, 그 요청이 끝난 뒤에 확인한다.
  await page.waitForLoadState('networkidle');
  expect(profileRequests).toEqual([]);

  await nickname.click();

  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByText('e2e@example.com')).toBeVisible();
});
