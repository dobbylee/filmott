import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import HighlightsRefresh from '@/components/admin/HighlightsRefresh';

const mockPost = vi.fn();

vi.mock('@/lib/api', () => ({
  default: {
    post: (...args: unknown[]) => mockPost(...args),
  },
}));

describe('HighlightsRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const refresh = async () => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<HighlightsRefresh />);
    const button = screen.getByRole('button', { name: '지금 갱신' });
    await user.click(button);
    return button;
  };

  it.each([
    [{ running: true }, '수집 중입니다. 1분쯤 뒤 홈에 반영됩니다.'],
    [{ saved: 3, failedLists: ['upcoming'] }, '목록 1개는 갱신하지 못했습니다.'],
    [{ saved: 90, failedLists: [] }, '갱신 완료'],
  ])('갱신 결과 %o를 구분해 알리고 잠시 뒤 지워야 한다', async (data, message) => {
    mockPost.mockResolvedValue({ data });

    await refresh();

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(mockPost.mock.calls).toEqual([['/highlights/refresh']]);
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  });

  it('실패 시 에러 메시지를 표시하고 다시 누를 수 있어야 한다', async () => {
    mockPost.mockRejectedValue(new Error('갱신 실패'));

    const button = await refresh();

    expect(await screen.findByText('갱신 실패')).toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it('로딩 중 버튼이 비활성화되어야 한다', async () => {
    let resolvePost: (value: { data: Record<string, never> }) => void = () => {};
    mockPost.mockReturnValue(
      new Promise((resolve) => {
        resolvePost = resolve;
      }),
    );

    const button = await refresh();
    expect(button).toBeDisabled();

    await act(async () => resolvePost({ data: {} }));
    expect(button).toBeEnabled();
  });
});
