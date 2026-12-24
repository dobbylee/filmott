import type { INestApplication } from '@nestjs/common';

/**
 * supertest에 넘길 앱을 127.0.0.1에 미리 연다.
 * 열지 않은 server를 넘기면 supertest가 요청마다 모든 주소(::)로 listen(0)하고 127.0.0.1로 접속한다.
 * macOS는 다른 프로세스가 127.0.0.1에만 연 포트도 그때 배정하므로, 요청이 그 프로세스로 가서
 * 404나 ECONNRESET으로 실패한다. 같은 주소로 열면 이미 쓰는 포트는 배정되지 않는다.
 */
export async function listenOnLoopback(app: INestApplication): Promise<void> {
  await app.listen(0, '127.0.0.1');
}
