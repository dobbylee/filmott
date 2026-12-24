import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@/types/auth';
import { createMockAuth } from './helpers/mockAuthContext';

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/link', () => ({
  default: ({ href, prefetch, children }: { href: string; prefetch?: boolean; children: ReactNode }) => (
    <a href={href} data-prefetch={String(prefetch)}>{children}</a>
  ),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth.value }));
vi.mock('@/lib/api', () => ({
  default: { get: vi.fn(async () => ({ data: {} })), delete: vi.fn(async () => ({ data: {} })) },
}));
vi.mock('@/components/profile/ProfileImageUploader', () => ({
  default: ({ updateUser }: { updateUser: (user: User) => void }) => (
    <button onClick={() => updateUser({ id: 1, nickname: '변경됨' } as User)}>이미지 변경</button>
  ),
}));
vi.mock('@/components/profile/NicknameEditor', () => ({
  default: ({ updateUser }: { updateUser: (user: User) => void }) => (
    <button onClick={() => updateUser({ id: 1, nickname: '변경됨' } as User)}>닉네임 변경</button>
  ),
}));
vi.mock('@/components/profile/WatchlistStats', () => ({ default: () => null }));
vi.mock('@/components/profile/OttSubscriptions', () => ({ default: () => null }));

import ProfilePage from '@/app/profile/page';
import CommentList from '@/components/review/CommentList';
import ReviewCard from '@/components/review/ReviewCard';

const now = '2026-12-24T00:00:00Z';
const author = { id: 10, nickname: '작성자' };

describe('프로필 변경 후 화면 갱신', () => {
  const updateUser = vi.fn();
  const logout = vi.fn(async () => true);

  beforeEach(() => {
    vi.clearAllMocks();
    auth.value = {
      ...createMockAuth(),
      user: { id: 1, nickname: '나', email: 'me@example.com' },
      isLoading: false,
      updateUser,
      logout,
    };
  });

  it.each(['이미지 변경', '닉네임 변경'])('%s 후 화면 캐시를 비워야 한다', (label) => {
    render(<ProfilePage />);
    fireEvent.click(screen.getByText(label));
    expect(updateUser).toHaveBeenCalledWith(expect.objectContaining({ nickname: '변경됨' }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it('탈퇴 후 메인으로 이동하고 화면 캐시를 비워야 한다', async () => {
    render(<ProfilePage />);
    fireEvent.click(screen.getByRole('button', { name: '회원 탈퇴' }));
    fireEvent.click(screen.getByRole('button', { name: '정말 탈퇴합니다' }));
    await waitFor(() => expect(router.refresh).toHaveBeenCalledTimes(1));
    expect(router.push).toHaveBeenCalledWith('/');
  });
});

describe('작성자 프로필 링크', () => {
  it('리뷰와 댓글 목록에서 프로필을 미리 불러오지 않아야 한다', () => {
    auth.value = createMockAuth();
    const { container } = render(
      <>
        <ReviewCard
          review={{ id: 1, userId: 10, contentId: 1, rating: 8, comment: '리뷰', likesCount: 0, createdAt: now, updatedAt: now, user: author }}
        />
        <CommentList
          comments={[{ id: 1, userId: 10, content: '댓글', createdAt: now, user: author }]}
          isLoading={false}
          page={1}
          totalPages={1}
          onLoadMore={vi.fn()}
          onDelete={vi.fn()}
        />
      </>,
    );

    const links = [...container.querySelectorAll('a[href="/profile/10"]')];
    expect(links).toHaveLength(4);
    expect(links.map((link) => link.getAttribute('data-prefetch'))).toEqual(Array(4).fill('false'));
  });
});
