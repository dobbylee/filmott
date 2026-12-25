import type { MetadataRoute } from 'next';
import { OTT_HUB_PATHS } from '@/lib/ott-hubs';
import { SERVER_API_BASE, withServerTimeout } from '@/lib/server-api';

const SITE_URL = 'https://filmott.kr';

export const dynamic = 'force-dynamic';

interface SitemapContent {
  tmdbId: number;
  contentType: string;
  lastModified?: string;
  updatedAt?: string;
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const staticPages: MetadataRoute.Sitemap = [
    {
      url: SITE_URL,
      changeFrequency: 'daily',
      priority: 1.0,
    },
    {
      url: `${SITE_URL}/discover`,
      changeFrequency: 'daily',
      priority: 0.9,
    },
    {
      url: `${SITE_URL}/privacy`,
      changeFrequency: 'yearly',
      priority: 0.2,
    },
    {
      url: `${SITE_URL}/terms`,
      changeFrequency: 'yearly',
      priority: 0.2,
    },
    ...OTT_HUB_PATHS.map((path) => ({
      url: `${SITE_URL}${path}`,
      changeFrequency: 'daily' as const,
      priority: 0.8,
    })),
  ];

  let contentPages: MetadataRoute.Sitemap = [];
  try {
    const res = await withServerTimeout(
      fetch(`${SERVER_API_BASE}/contents/sitemap`, { cache: 'no-store' }),
    );
    if (res.ok) {
      const contents: SitemapContent[] = await res.json();
      const maxContent = 50000 - staticPages.length;

      contentPages = contents.slice(0, maxContent).map((c) => {
        const modified = c.lastModified ?? c.updatedAt;

        return {
          url: `${SITE_URL}/contents/${c.contentType}/${c.tmdbId}`,
          lastModified: modified ? new Date(modified) : undefined,
          changeFrequency: 'weekly' as const,
          priority: 0.7,
        };
      });
    }
  } catch {
    // sitemap 생성 실패 시 정적 페이지만 반환
  }

  return [...staticPages, ...contentPages];
}
