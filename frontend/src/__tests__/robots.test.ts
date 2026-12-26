import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Group {
  agents: string[];
  rules: string[];
}

/** 연속된 User-agent 줄은 한 그룹이고, 이름이 맞는 그룹이 있으면 `*` 그룹은 쓰이지 않는다(RFC 9309). */
function parseRobots(text: string): { groups: Group[]; sitemaps: string[] } {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  for (const line of text.split('\n')) {
    const [, key, value] = /^([A-Za-z-]+):\s*(.*?)\s*$/.exec(line) ?? [];
    const last = groups.at(-1);
    if (key === 'Sitemap') sitemaps.push(value);
    else if (key === 'User-agent') {
      if (last && last.rules.length === 0) last.agents.push(value.toLowerCase());
      else groups.push({ agents: [value.toLowerCase()], rules: [] });
    } else if (key) last?.rules.push(`${key}: ${value}`);
  }
  return { groups, sitemaps };
}

const { groups, sitemaps } = parseRobots(readFileSync('public/robots.txt', 'utf8'));
const rulesFor = (agent: string) => {
  const named = groups.filter(({ agents }) => agents.includes(agent.toLowerCase()));
  return (named.length > 0 ? named : groups.filter(({ agents }) => agents.includes('*')))
    .flatMap(({ rules }) => rules);
};

describe('robots.txt', () => {
  it.each([
    'Baiduspider',
    'ElevenlabsCrawler',
    'ExaSearchBot',
    'SemrushBot',
    'AhrefsBot',
    'SERankingBacklinksBot',
    'DotBot',
  ])('%s는 전체를 차단해야 한다', (agent) => {
    expect(rulesFor(agent)).toEqual(['Disallow: /']);
  });

  it.each(['Yeti', 'Googlebot', 'bingbot', 'Applebot', 'OtherBot'])(
    '%s는 공통 규칙을 그대로 따라야 한다',
    (agent) => {
      expect(rulesFor(agent)).toEqual([
        'Allow: /',
        'Disallow: /admin',
        'Disallow: /admin/*',
        'Disallow: /auth',
        'Disallow: /auth/*',
        'Disallow: /api',
        'Disallow: /api/*',
        'Disallow: /profile',
        'Disallow: /profile/*',
        'Disallow: /search',
      ]);
    },
  );

  it('sitemap 주소는 그룹과 관계없이 유지해야 한다', () => {
    expect(sitemaps).toEqual(['https://filmott.kr/sitemap.xml']);
  });
});
