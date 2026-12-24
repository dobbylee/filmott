import sharp from 'sharp';
import { isSupportedImage } from './image-type.util';

describe('isSupportedImage', () => {
  const source = () =>
    sharp({
      create: { width: 2, height: 2, channels: 3, background: 'red' },
    });

  it.each(['jpeg', 'png', 'webp', 'gif'] as const)(
    '실제 %s 파일을 허용해야 한다',
    async (format) => {
      expect(isSupportedImage(await source().toFormat(format).toBuffer())).toBe(
        true,
      );
    },
  );

  it('AVIF·TIFF·SVG와 빈 파일, 다른 RIFF 파일은 거부해야 한다', async () => {
    expect(isSupportedImage(await source().avif().toBuffer())).toBe(false);
    expect(isSupportedImage(await source().tiff().toBuffer())).toBe(false);
    expect(isSupportedImage(Buffer.from('<svg xmlns="..."></svg>'))).toBe(
      false,
    );
    expect(isSupportedImage(Buffer.alloc(0))).toBe(false);
    expect(isSupportedImage(Buffer.from('RIFF0000WAVE'))).toBe(false);
  });
});
