import Image, { type ImageProps } from 'next/image';

/** CDN 절대 URL과 '/xxx.jpg' 형식의 경로를 모두 받는다. */
export function replaceTmdbSize(url: string, targetSize: string): string {
  if (url.startsWith('/')) {
    return `https://image.tmdb.org/t/p/${targetSize}${url}`;
  }

  return url.replace(
    /https:\/\/image\.tmdb\.org\/t\/p\/[^/]+/,
    `https://image.tmdb.org/t/p/${targetSize}`,
  );
}

/** TMDB CDN이 이미 WebP와 여러 크기를 제공하므로 Next.js 이미지 최적화를 거치지 않는다. */
export default function TmdbImage(props: ImageProps) {
  return <Image {...props} alt={props.alt} unoptimized />;
}
