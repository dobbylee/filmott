import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import ContentDetailRefresher from '@/components/content/ContentDetailRefresher';

const mockPost = vi.fn();
vi.mock('@/lib/api', () => ({
  default: { post: (...args: unknown[]) => mockPost(...args) },
}));

const HOUR_MS = 60 * 60 * 1000;
const hoursAgo = (hours: number) =>
  new Date(Date.now() - hours * HOUR_MS).toISOString();

describe('ContentDetailRefresher', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-26T00:00:00Z') });
    mockPost.mockReset();
    mockPost.mockResolvedValue(undefined);
  });
  afterEach(() => vi.useRealTimers());

  // 요청한 작품은 탭이 열려 있는 동안 기억하므로 테스트마다 다른 id를 쓴다.
  it('저장된 지 72시간이 지난 작품은 화면이 뜬 뒤 갱신을 한 번 요청해야 한다', () => {
    const element = (
      <ContentDetailRefresher tmdbId="1" contentType="movie" updatedAt={hoursAgo(72)} />
    );
    const { container, unmount } = render(element);
    unmount();
    render(element);

    expect(container.firstChild).toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith('/contents/movie/1/refresh');
  });

  it.each([
    ['72시간이 지나지 않은 작품', hoursAgo(71)],
    ['확인 시각을 읽을 수 없는 작품', ''],
  ])('%s은 요청하지 않아야 한다', (_name, updatedAt) => {
    render(
      <ContentDetailRefresher tmdbId="2" contentType="tv" updatedAt={updatedAt} />,
    );

    expect(mockPost).not.toHaveBeenCalled();
  });

  it('서버 렌더링만으로는 요청하지 않아야 한다', () => {
    const html = renderToString(
      <ContentDetailRefresher tmdbId="3" contentType="movie" updatedAt={hoursAgo(100)} />,
    );

    expect(html).toBe('');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('다른 작품으로 바뀌면 그 작품의 갱신을 요청해야 한다', () => {
    const updatedAt = hoursAgo(100);
    const { rerender } = render(
      <ContentDetailRefresher tmdbId="4" contentType="movie" updatedAt={updatedAt} />,
    );
    rerender(
      <ContentDetailRefresher tmdbId="5" contentType="tv" updatedAt={updatedAt} />,
    );

    expect(mockPost.mock.calls).toEqual([
      ['/contents/movie/4/refresh'],
      ['/contents/tv/5/refresh'],
    ]);
  });

  it('요청이 실패해도 처리되지 않은 오류를 남기지 않아야 한다', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.useRealTimers();
    try {
      mockPost.mockRejectedValue(new Error('Network Error'));
      render(
        <ContentDetailRefresher tmdbId="6" contentType="movie" updatedAt={hoursAgo(100)} />,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(mockPost).toHaveBeenCalledTimes(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
