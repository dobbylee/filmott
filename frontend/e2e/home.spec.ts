import { expect, test } from '@playwright/test';

test('메인 페이지가 채팅과 최근 리뷰 섹션을 표시해야 한다', async ({ page }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: '오늘 뭐 볼까?' })).toBeVisible();
  await expect(page.getByPlaceholder('메시지를 입력하세요.')).toBeVisible();
  await expect(page.getByRole('heading', { name: '최근 리뷰' })).toBeVisible();
  await expect(page.getByText('결정적 fixture 리뷰').first()).toBeVisible();
});

test('OTT 탭을 바꾸면 그 OTT의 인기작을, 예정작에는 공개일을 보여줘야 한다', async ({
  page,
}) => {
  await page.goto('/');

  const netflix = page.getByRole('link', { name: /Fixture 넷플릭스 인기작/ });
  await expect(netflix).toBeVisible();
  await page.getByRole('button', { name: '디즈니+' }).click();
  await expect(
    page.getByRole('link', { name: /Fixture 디즈니 인기작/ }),
  ).toBeVisible();
  await expect(netflix).toHaveCount(0);

  const upcoming = page.getByRole('link', { name: /Fixture 예정작/ });
  await expect(upcoming).toContainText('1월 5일');
  await expect(upcoming).toContainText('넷플릭스 · 시즌 3');
});
