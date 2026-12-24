/**
 * 파일 앞부분의 서명으로 실제 이미지 형식을 확인한다.
 * 요청의 MIME 타입은 보낸 쪽이 정하므로 SVG·HEIF 등을 디코더에 넘기지 않게 막는다.
 */
export function isSupportedImage(buffer: Buffer): boolean {
  const ascii = (start: number, end: number) =>
    buffer.subarray(start, end).toString('latin1');

  return (
    ascii(0, 3) === '\xff\xd8\xff' || // JPEG
    ascii(0, 8) === '\x89PNG\r\n\x1a\n' ||
    ascii(0, 6) === 'GIF87a' ||
    ascii(0, 6) === 'GIF89a' ||
    (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP')
  );
}
