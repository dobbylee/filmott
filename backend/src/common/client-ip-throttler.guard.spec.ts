import { getClientIpKey } from './client-ip-throttler.guard';

describe('getClientIpKey', () => {
  it.each([
    ['203.0.113.1', '203.0.113.1'],
    ['::ffff:203.0.113.1', '203.0.113.1'],
    [undefined, 'unknown'],
  ])('%s는 %s로 구분해야 한다', (ip, expected) => {
    expect(getClientIpKey(ip)).toBe(expected);
  });

  it('같은 /64의 IPv6 주소는 표기와 관계없이 하나로 묶어야 한다', () => {
    const key = '2001:db8:0:1::/64';
    expect(getClientIpKey('2001:db8:0:1::1')).toBe(key);
    expect(getClientIpKey('2001:0db8:0000:0001:ffff:1:2:3')).toBe(key);
    expect(getClientIpKey('2001:DB8:0:1:aaaa::')).toBe(key);
  });

  it('다른 /64는 구분해야 한다', () => {
    expect(getClientIpKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(getClientIpKey('2001:db8:0:2::1')).toBe('2001:db8:0:2::/64');
    expect(getClientIpKey('::1')).toBe('0:0:0:0::/64');
  });
});
