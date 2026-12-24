# 검증 안내

명령의 내용은 각 package.json과 CI가 정의한다. 저장소 루트에서 실행한다.

## 커밋 전 필수 검사

| 변경 | 명령 |
| --- | --- |
| backend | `npm run check:backend` + `npm --prefix backend run test:e2e` |
| schema·migration·relation·raw SQL·검색·랭킹·리뷰/감상기록 | 위 검사 + `npm --prefix backend run test:integration` |
| frontend | `npm run check:frontend` |
| 주요 사용자 흐름 | 위 검사 + `npm --prefix frontend run test:e2e` |
| ops·배포 설정 | `npm run check:ops`. 변경에 따라 Compose config, `nginx -t`, `bash scripts/nginx-docker-dns.test.sh`, [모니터링 검증](../ops/monitoring/README.md) |
| 하네스 문서 | `npm run check:harness` |
| 릴리즈 | `npm run check:release`. ARM64 build와 운영 확인은 별도 |

- focused 테스트: `npm --prefix backend test -- --runInBand 파일패턴`, `npm --prefix frontend test -- 파일경로`
- 같은 입력으로 통과한 검사는 반복하지 않는다. 실행하지 못한 검사와 local/CI/운영 결과는 구분해서 보고한다.

## 독립 리뷰

프로덕션 동작·구조, DB, 배포·운영 설정과 스크립트, CI gate를 바꾸거나 테스트·하네스의 안전장치를 옮기거나 줄이면 focused 검사 후 커밋 전에 `reviewer`에게 맡긴다. 위임한 작업은 통합 전에 맡긴다. 오타·문구·단순 스타일, 테스트 추가, 채택 전의 되돌리기 쉬운 실험은 생략할 수 있다.

- 지적을 고치면서 동작이 바뀌면 같은 리뷰어에게 수정 내용을 다시 맡긴다. 문구나 포맷만 고쳤으면 생략한다.
- 유효한 지적이 남지 않으면 끝낸다. 채택하지 않은 지적은 이유를 보고한다. 두 번 재리뷰해도 새 문제가 나오면 더 고치기 전에 설계를 다시 본다.
- 리뷰를 마친 뒤 필수 검사를 실행한다. 검사 실패를 고치면서 동작이 바뀌면 그 부분도 다시 리뷰한다.

## 테스트 작성

- DB·SDK 경계의 계약은 mock만으로 확인하지 않는다. 실제 query나 SDK parser를 통과하는 대표 검사를 둔다.
- fixture에는 잘못된 구현을 구분할 후보를 넣는다. 예: 거리와 인기도가 충돌하는 순위, 임계값 양쪽.
- catch·retry·취소·background 안의 assertion은 삼켜질 수 있다. 값을 기록해 테스트 본문에서 검사하고, 회귀를 일부러 넣어 실패하는지 확인한다.
- `createContractApp`은 HTTP/fetch/S3 경계의 assertion 실패를 close에서 다시 던진다. 반환된 stream의 이후 이벤트는 테스트 본문에서 확인한다.
- 모듈 의존은 `backend/test/architecture`, 실제 provider/entity 소유권은 `architecture-contract.e2e-spec.ts`(`test:e2e`)가 검사한다. 분석하지 못한 동적 로딩은 통과로 처리하지 않는다.

## DB·브라우저 격리

- e2e/integration은 데이터를 초기화한다. 이름에 test 또는 integration이 있는 pgvector DB만 쓰고, `TEST_DB_HOST`, `TEST_DB_PORT`, `TEST_DB_USERNAME`, `TEST_DB_PASSWORD`, `TEST_DB_NAME`을 현재 프로세스에 주입한다. 사용자 container·volume은 쓰지 않는다.
- `test:integration:optional`은 필수 검사를 대신하지 않는다.
- Playwright 기본 포트는 3200(app)/3201(fixture)이다. 충돌하면 기존 프로세스를 종료하지 말고 `E2E_FRONTEND_PORT`/`E2E_FIXTURE_BACKEND_PORT`를 바꾼다.
- `npm --prefix frontend run build`는 개발 서버의 `.next`를 덮어쓴다. 검증에는 격리 빌드인 `npm --prefix frontend run build:check`를 쓴다.
- 실제 OpenAI smoke는 비용이 들므로 요청받았을 때만 실행한다.
