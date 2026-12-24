import { Injectable } from '@nestjs/common';
import { Registry } from '@prometheus-io/client';

// 앱 인스턴스마다 하나만 두는 전용 registry. 전역 기본 registry는 쓰지 않는다.
// 지표 이름은 `filmott_`로 시작하고 label은 고정된 값 집합만 쓴다.
@Injectable()
export class MetricsRegistry {
  readonly registry = new Registry();
}
