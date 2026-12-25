import Link from 'next/link';
import TmdbImage from '@/components/common/TmdbImage';
import { OTT_HUBS, OTT_HUB_TYPES, ottHubPath } from '@/lib/ott-hubs';
import { TMDB_IMAGE_BASE } from '@/types/content';

export default function OttHubLinks() {
  return (
    <section aria-labelledby="ott-hubs-heading">
      <h2
        id="ott-hubs-heading"
        className="mb-6 text-2xl font-bold tracking-tight text-white"
      >
        OTT별로 보기
      </h2>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {OTT_HUBS.map((hub) => (
          <li
            key={hub.slug}
            className="flex items-center gap-3 rounded-2xl border border-white/5 bg-white/5 p-4"
          >
            <TmdbImage
              src={`${TMDB_IMAGE_BASE}/w92${hub.logo}`}
              alt=""
              width={40}
              height={40}
              className="rounded-lg"
            />
            <div>
              <p className="font-semibold text-white">{hub.name}</p>
              <div className="mt-1 flex gap-3 text-sm text-white/70">
                {OTT_HUB_TYPES.map(({ type, label }) => (
                  <Link
                    key={type}
                    href={ottHubPath(hub.slug, type)}
                    // 목록 페이지 10개를 홈에서 미리 내려받지 않는다.
                    prefetch={false}
                    aria-label={`${hub.name} ${label}`}
                    className="transition-colors hover:text-white"
                  >
                    {label}
                  </Link>
                ))}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
