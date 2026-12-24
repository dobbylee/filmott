import { Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { isIPv6 } from 'node:net';

const IPV4_MAPPED_PREFIX = /^::ffff:(?=\d+\.)/i;
const IPV6_NETWORK_GROUPS = 4;

/**
 * 요청 제한에 쓸 방문자 키. IPv6 회선은 보통 /64 전체를 받으므로
 * 주소만 바꿔 제한을 우회하지 못하게 /64 단위로 묶는다.
 */
export function getClientIpKey(ip: string | undefined): string {
  if (!ip) return 'unknown';
  const address = ip.replace(IPV4_MAPPED_PREFIX, '');
  if (!isIPv6(address)) return address;

  const [head, tail] = address.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const missing =
    tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
  const network = [
    ...headGroups,
    ...Array<string>(missing).fill('0'),
    ...tailGroups,
  ]
    .slice(0, IPV6_NETWORK_GROUPS)
    .map((group) => parseInt(group, 16).toString(16));
  return `${network.join(':')}::/64`;
}

@Injectable()
export class ClientIpThrottlerGuard extends ThrottlerGuard {
  protected getTracker(req: { ip?: string }): Promise<string> {
    return Promise.resolve(getClientIpKey(req.ip));
  }
}
