import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import HighlightSections, {
  type Highlights,
} from '@/components/home/HighlightSections';

const content = (id: number, title: string) => ({
  id,
  tmdbId: id,
  contentType: 'tv' as const,
  title,
  releaseDate: '2026-05-01',
});

describe('HighlightSections', () => {
  it('인기작에는 순위 번호 없이 연도와 유형을, 예정작에는 공개일과 OTT·시즌을 표시해야 한다', () => {
    const highlights: Highlights = {
      popular: [
        {
          service: { id: 'netflix', name: '넷플릭스' },
          contents: [content(11, '인기 시리즈')],
        },
      ],
      upcoming: [
        {
          serviceName: '디즈니+',
          releaseDate: '2027-01-06',
          season: null,
          content: content(12, '신작'),
        },
        {
          serviceName: '넷플릭스',
          releaseDate: '2027-01-15',
          season: 3,
          content: content(13, '새 시즌'),
        },
      ],
    };
    render(<HighlightSections highlights={highlights} />);

    expect(screen.getByRole('link', { name: /인기 시리즈/ }).textContent).toBe(
      '데이터 없음인기 시리즈2026시리즈',
    );
    expect(screen.getByRole('link', { name: /신작/ }).textContent).toBe(
      '데이터 없음1월 6일신작디즈니+',
    );
    expect(screen.getByRole('link', { name: /새 시즌/ }).textContent).toBe(
      '데이터 없음1월 15일새 시즌넷플릭스 · 시즌 3',
    );
  });

  it('비어 있는 구역은 제목도 표시하지 않아야 한다', () => {
    const { container } = render(
      <HighlightSections highlights={{ popular: [], upcoming: [] }} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
