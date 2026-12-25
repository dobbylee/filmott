import Link from "next/link";
import TmdbImage from "@/components/common/TmdbImage";
import { OTT_HUBS, OTT_HUB_TYPES, ottHubPath } from "@/lib/ott-hubs";
import { TMDB_IMAGE_BASE } from "@/types/content";

export default function OttHubLinks() {
  return (
    <section aria-labelledby="ott-hubs-heading">
      <h2
        id="ott-hubs-heading"
        className="mb-6 text-2xl font-bold tracking-tight text-white"
      >
        OTT별로 보기
      </h2>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {OTT_HUBS.map((hub) => (
          <li
            key={hub.slug}
            className="flex items-center gap-3 rounded-2xl border border-white/5 bg-white/5 p-4"
          >
            <div className="flex w-14 shrink-0 flex-col items-center gap-1.5">
              <TmdbImage
                src={`${TMDB_IMAGE_BASE}/w92${hub.logo}`}
                alt=""
                width={40}
                height={40}
                className="rounded-lg"
              />
              <p className="whitespace-nowrap text-sm font-bold text-white">
                {hub.name}
              </p>
            </div>
            <div className="flex flex-1 gap-2 text-sm text-white xl:flex-none">
              {OTT_HUB_TYPES.map(({ type, label }) => (
                <Link
                  key={type}
                  href={ottHubPath(hub.slug, type)}
                  // 목록 페이지 10개를 홈에서 미리 내려받지 않는다.
                  prefetch={false}
                  aria-label={`${hub.name} ${label}`}
                  className="flex-1 whitespace-nowrap rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-center leading-none transition-colors hover:border-white/30 hover:bg-white/20"
                >
                  {label}
                </Link>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
