import { Suspense } from 'react';
import type { Metadata } from 'next';
import { fetchApi } from '@/lib/fetcher';
import HighlightSections, {
  POPULAR_TITLE,
  type Highlights,
} from '@/components/home/HighlightSections';
import RecentReviewItem from '@/components/review/RecentReviewItem';
import OttHubLinks from '@/components/home/OttHubLinks';
import ChatSection from '@/components/chat/ChatSection';
import type { Review } from '@/types/review';
import SectionError from '@/components/common/SectionError';

export const metadata: Metadata = {
  alternates: {
    canonical: '/',
  },
};

/* ---- Data Fetchers ---- */

async function fetchHighlights(): Promise<Highlights> {
  return fetchApi<Highlights>('/highlights', {
    next: { revalidate: 21600, tags: ['rankings'] },
  });
}

async function fetchRecentReviews(): Promise<Review[]> {
  return fetchApi<Review[]>('/reviews/recent?limit=10', {
    next: { revalidate: 21600, tags: ['recent-reviews'] },
  });
}

/* ---- Sections ---- */

async function HighlightsSection() {
  const highlights = await fetchHighlights().catch(() => null);

  if (!highlights) {
    return <SectionError title={POPULAR_TITLE} />;
  }

  return <HighlightSections highlights={highlights} />;
}

async function RecentReviewsSection() {
  const reviews = await fetchRecentReviews().catch(() => null);

  if (!reviews) {
    return <SectionError title="최근 리뷰" />;
  }

  if (reviews.length === 0) return null;

  return (
    <section>
      <div className="mb-6">
        <h2 className="text-2xl font-bold tracking-tight text-white">최근 리뷰</h2>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {reviews.slice(0, 6).map((review) => (
          <RecentReviewItem key={review.id} review={review} />
        ))}
      </div>
    </section>
  );
}

/* ---- Skeletons ---- */

function SectionSkeleton({ title }: { title: string }) {
  return (
    <section className="py-8">
      <h2 className="mb-4 text-2xl font-bold tracking-tight text-white/80">{title}</h2>
      <div className="flex gap-4 overflow-hidden">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-[280px] w-[180px] flex-shrink-0 animate-pulse rounded-xl bg-white/5" />
        ))}
      </div>
    </section>
  );
}

function ReviewSkeleton() {
  return (
    <section className="py-8">
      <h2 className="mb-6 text-2xl font-bold tracking-tight text-white">최근 리뷰</h2>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="h-[120px] animate-pulse rounded-2xl bg-white/5" />
        ))}
      </div>
    </section>
  );
}

/* ---- Page ---- */

export default function HomePage() {
  return (
    <div className="mx-auto w-full max-w-7xl px-4 space-y-12 pt-8 pb-20">
      <ChatSection />

      <Suspense fallback={<SectionSkeleton title={POPULAR_TITLE} />}>
        <HighlightsSection />
      </Suspense>

      <OttHubLinks />

      <Suspense fallback={<ReviewSkeleton />}>
        <RecentReviewsSection />
      </Suspense>
    </div>
  );
}
