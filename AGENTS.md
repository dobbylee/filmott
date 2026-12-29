# filmott

## 일하는 방식

- 사용자와 대화하는 세션이 루트다. 범위 결정·위임·통합·승인 요청을 맡고, 주 작업 트리와 `docs/`는 루트만 쓴다.
- 독립된 일이 둘 이상이거나 기다리는 시간이 생기면 묻지 않고 병렬로 진행한다. 사용자가 직접 보며 답할 일은 별도 세션으로 연다. 위임하기 전에 [위임 안내](agent-harness/delegation.md)를 읽는다.
- 목표가 분명하면 조사부터 검증·독립 리뷰·로컬 커밋까지 묻지 않고 끝낸다. 커밋은 작업 단위로 나눈다. 제품 방향이 갈리거나 되돌리기 어려울 때만 먼저 묻는다.
- 이어서 할 작업은 `docs/current-task.md`, 큰 작업의 계획은 `docs/plans/YYYY-MM/`에 둔다. 둘 다 ignored 로컬 기록이다.
- 버그 수정에는 회귀 테스트를 넣는다. 커밋 전 필수 검사와 리뷰 기준은 [검증 안내](agent-harness/testing.md)를 따른다.
- 사용자가 바로잡았거나, 재작업했거나, 검증이 잘못 통과했을 때만 `docs/harness-log.md`에 한 줄로 남긴다. 반복되면 테스트·스크립트·설정으로 막고, 불가능할 때만 문서 규칙을 추가한다.

## 확인이 필요한 일

- push·배포는 요청받았을 때만 한다. “배포까지”는 push, CI, 배포, 운영 확인을 모두 포함한다.
- 운영 DB·서버 변경, 데이터 삭제·초기화, CASCADE 삭제(영향 테이블 제시), `.env*` 수정, 새 유료 사용, 외부 발송은 매번 확인한다.
- 운영 DB는 변경 전에 backup/restore 상태를 확인하고, dump는 복원 확인 전에 지우지 않는다.
- 사용자의 개발 서버·프로세스·미커밋 변경을 건드리지 않는다. 자신이 만든 자원만 정리하고, 자신이 바꾼 부분만 staging한다.
- push한 커밋은 amend하지 않는다. ignored 파일은 요청 없이 커밋하지 않는다.

## 코드

- 코드는 주석에 기대지 않고 읽히게 쓴다. 이름·구조·타입·테스트로 먼저 드러내고, 주석은 코드로 표현할 수 없으면서 모르면 잘못 고치게 되는 제약만 한두 줄로 남긴다. 설정과 스크립트도 같다. 배경과 이유는 커밋 메시지에 쓴다.
- 프로덕션에 `any`를 쓰지 않는다. 외부 입력(JSON·API·cookie·raw SQL)은 `unknown`에서 좁히고 TypeORM raw 결과에는 타입을 명시한다. lint 완화로 해결하지 않는다.
- DB는 `synchronize: false`. schema는 migration으로만 바꾸고, raw SQL이 필요하면 이유와 롤백 영향을 남긴다.
- 테스트 설명은 한국어로 쓴다. 커밋 제목은 영어 conventional prefix와 한국어 설명이다.
- 주요 버튼은 `from-fuchsia-700 to-indigo-600` 그라데이션을 우선 쓴다. Pagination에 마지막 페이지 버튼을 두지 않는다(API 10000건 제한).

## 배포

- Docker image 변경은 `docker build --platform linux/arm64`, migration은 로컬 `npm --prefix backend run migration:run` 성공을 push 전에 확인한다.
- 전환은 blue-green script의 reload·복구 순서를 따른다. 완료 기준은 해당 SHA의 CI/Deploy 성공, active slot, https://filmott.kr 200, 변경한 기능의 동작과 새 오류가 없는 것이다.
