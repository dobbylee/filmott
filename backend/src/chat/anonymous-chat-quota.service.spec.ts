import type { ConfigService } from '@nestjs/config';
import { AnonymousChatQuotaService } from './anonymous-chat-quota.service';

const create = (value?: string) =>
  new AnonymousChatQuotaService({
    get: () => value,
  } as unknown as ConfigService);

const countUntilBlocked = (quota: AnonymousChatQuotaService) => {
  for (let used = 0; used <= 1000; used++) {
    try {
      quota.consume(`203.0.${used >> 8}.${used & 255}`);
    } catch (error) {
      expect(error).toMatchObject({ status: 429 });
      return used;
    }
  }
  throw new Error('상한에 걸리지 않았습니다.');
};

describe('AnonymousChatQuotaService', () => {
  afterEach(() => jest.useRealTimers());

  it.each([
    ['3', 3],
    ['0', 0],
    [undefined, 200],
    ['', 200],
    ['many', 200],
    ['-1', 200],
  ])('설정 %p이면 하루 %p건까지 허용해야 한다', (value, expected) => {
    expect(countUntilBlocked(create(value))).toBe(expected);
  });

  it('한국 시간 자정이 지나면 다시 허용해야 한다', () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T14:59:59Z') });
    const quota = create('1');
    quota.consume('203.0.113.1');
    expect(() => quota.consume('203.0.113.2')).toThrow('로그인하면 계속');
    jest.setSystemTime(new Date('2026-12-24T15:00:00Z'));
    expect(() => quota.consume('203.0.113.1')).not.toThrow();
  });

  it('한 방문자는 하루 30건까지만 쓰고 다른 방문자를 막지 않아야 한다', () => {
    jest.useFakeTimers({ now: new Date('2026-12-24T03:00:00Z') });
    const quota = create();
    // 같은 IPv6 회선(/64) 안에서 주소를 바꿔도 한 방문자로 센다.
    for (let used = 0; used < 30; used++) quota.consume(`2001:db8::${used}`);
    expect(() => quota.consume('2001:db8::ffff')).toThrow('로그인하면 계속');
    expect(() => quota.consume('203.0.113.1')).not.toThrow();

    jest.setSystemTime(new Date('2026-12-25T03:00:00Z'));
    expect(() => quota.consume('2001:db8::1')).not.toThrow();
  });
});
