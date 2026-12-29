# Filmott 최소 운영 관측

2A의 실제 Nest 메모리 endpoint와 Nginx 내부 listener를 Alloy로 수집한다. 이 폴더는 기본 배포와 분리되어 있으며, token 없이 기본 blue-green 배포를 실행할 수 있다. 실행 환경은 Linux ARM64다.

## 수집과 예산

- `nginx:9080/metrics` → active backend가 내보내는 `filmott_` 접두사 앱 지표(heap used/limit·RSS, 채팅 응답 시간 등). `nginx:9080/release` → 현재 Nginx slot/SHA. 두 scrape는 별도 요청이므로 전환 순간의 원자적 snapshot은 아니다.
- scrape 30초/timeout 8초. 전송 허용 범위는 job별로 고정한다(`config.alloy`의 `prometheus.relabel "allowed"`).
  - `filmott-process`: `filmott_[a-zA-Z0-9_]+`, `up`, 한도 대비 사용량용 `scrape_samples_scraped`·`scrape_sample_limit`(`extra_metrics = true`). 단 `filmott_active_release_info`는 release scrape에서만 받고, 앱 지표에 붙은 `slot`·`sha`는 값을 비워 없앤다(앱 응답으로 release를 위조하거나 이 두 label로 임의 값을 보내지 못한다).
  - `filmott-release`: `filmott_active_release_info`, `up`. `filmott-collector`: `up`과 remote-write 상태 3종.
  - label 이름: `__name__|job|instance|slot|sha|le|stage|outcome|cache|task`만 남기고(`slot`·`sha`는 release job에서만 남는다) 고정 `service`/`environment`를 붙인다. backend는 새 지표에 `le`, `stage`, `outcome`, `cache`, `task` 밖의 label을 쓰지 않는다.
  - label 값: `stage|outcome|cache|task`는 32자 이하 `[a-z0-9_]`, `le`는 숫자 형식(`[0-9]{1,24}(\.[0-9]{1,24})?([eE][+-]?[0-9]{1,3})?`)이나 `+Inf`여야 한다. 음수 경계는 받지 않는다. 하나라도 어긋난 series는 **통째로 버린다**. 이메일·URL·한글 문장·하이픈이 든 UUID·전화번호(`010-1234-5678`)처럼 `-`·`@`·`/`·공백·대문자가 든 값은 전송되지 않는다.
  - 이 검사로 **막지 못하는 값**: 숫자만 있는 id, 소문자 영단어(닉네임, 한 단어 검색어), 32자 이하 소문자 hex(하이픈 없는 hash·token 일부), `le`에 넣은 숫자. 값의 의미는 검사할 수 없으므로 backend가 고정 목록(enum)으로만 값을 정하고 테스트로 고정한다.
  - Prometheus 3 parser는 classic histogram의 `le`를 float 표기로 바꾼다(`1` → `1.0`). query에서 `le`를 정확히 지정할 때 주의한다.
- 지표 추가 규칙: 이름이 `filmott_`로 시작하고 위 label 이름·값 규칙을 지키면 서버 작업 없이 다음 배포부터 수집된다. 이 규칙이나 상한을 바꿀 때만 collector 재생성이 필요하다. label이 있는 series는 프로세스 시작 때 0으로 만들어 둔다. 처음 나타난 series의 첫 값은 `increase`가 세지 않아 재시작·slot 전환 직후 건수가 빠지기 때문이다. 이 전제에서 series 수는 요청 수와 무관하게 시작부터 고정된다.
- 허용하지 않은 label이 붙은 경우: label은 지워지고 값은 남는다. 그 label만 다른 series가 여럿이면 지운 뒤 같은 series가 되어 **같은 시각의 첫 값만 남는다**. 나머지는 대개 조용히 사라지지만, 두 값이 다른 remote-write 묶음(`max_samples_per_send`)으로 갈리면 수신 쪽이 400(duplicate sample)으로 거부해 `prometheus_remote_storage_samples_failed_total`이 오른다(로컬 Alloy v1.20 + Prometheus 3에서 확인). 개인정보는 새지 않지만 합계·rate가 틀리고, 첫 series가 사라지면 counter가 다른 series 값으로 바뀌어 증감이 튄다. Grafana Cloud(Mimir)의 동작은 확인하지 않았다. 새 지표의 label은 backend 테스트에서 고정한다.
- `filmott-process` scrape 상한: `sample_limit = 1000`, `body_size_limit = "256KiB"`. release는 4 sample/4KiB 그대로다.
  - 예상 규모: backend가 모든 label series를 시작 때 0으로 만들어 두므로 요청 전 sample 수가 곧 최대치다. 작성 시점 backend 기준 258(메모리 3 + 시작 시각 1 + 채팅 183: histogram 4종 × 15 bucket, `stage` 5값·`outcome` 3값, gauge·counter + cache·background 작업·연결 끊긴 채팅 지표 46 + HTTP 응답 결과 5 + TMDB 요청 20)에 `up`·scrape 사용량 2를 더해 `filmott-process` 261 series다. 정확한 수는 여기에만 적는다. 요청이 쌓여도 늘지 않고, 지표나 label 값을 추가할 때만 늘어난다.
  - 상한을 1개라도 넘으면 부분 수집 없이 scrape 전체가 실패한다(`up=0`이 되고 메모리 지표도 끊겨 기존 scrape 실패·데이터 누락 경고가 울린다). 그래서 현재 규모의 4배 이상을 둔다. `scrape_samples_scraped{job="filmott-process"} / scrape_sample_limit{job="filmott-process"}`(대시보드 "앱 지표 sample 수 / scrape 한도")가 60%를 넘기 시작하면 상한을 올리기 전에 label 값을 줄인다.
  - Grafana Cloud Free는 active series 10k다. Pro 문서 기준 과금 사용량은 `max(active series, 총 DPM / 1)`이고 30초 scrape는 series당 2 DPM이므로, 상한까지 차도 1000 series × 2 = 2000(Free의 20%)이다. Free에 같은 DPM 규칙이 적용되는지는 공개 문서에 없어 보수적으로 같다고 본다. 나머지는 synthetic probe와 여유분이다.
  - 응답 크기: HELP/TYPE를 포함해 sample당 200B로 잡아도 1000 sample은 약 200KB라 256KiB 안이다. body 한도보다 sample 한도가 먼저 걸린다(integration 검사가 `body_size_limit ≥ 200B × sample_limit`을 확인한다).
  - collector 자원: 1000 series면 시간당 12만 sample로 WAL은 수 MB/시간이다. 1시간 보존 목표로도 WAL tmpfs 256MiB·memory 768MiB에 비해 작다(추정치이며 실제 사용량은 `docker stats`로 확인한다).
- Nginx 9080은 `proxy_buffering off`로 backend 응답을 그대로 흘리고 전역 gzip을 적용하며 응답 크기 제한이 없어 바꾸지 않았다. integration 검사는 `sample_limit`과 같은 크기의 응답이 실제 Nginx를 지나 모두 도착하는지, 1개를 넘기면 `up=0`이 되고 `scrape_samples_scraped`가 실제 수(한도+1)를 보고했다가 복구되는지를 확인한다.
- collector CPU0.5, memory768MiB(swap추가없음), PID128, WAL tmpfs256MiB, 임시경로16MiB, 로그 최대10MiB×3. host port·Docker socket·host filesystem·privileged 권한은 없다. readonly filesystem과nonroot UID/GID473으로 실행한다.
- WAL는최대1시간보존을목표로하며15분마다truncate한다. 이것은정확한보존보장이아니다. 실제용량hard limit은tmpfs이며memory한도에도포함된다. collector재생성시WAL가사라지고,장애가길면표본이손실된다. 누락은Cloud경고/그래프공백으로표시하며0으로보정하지않는다.
- 원격endpoint: Japan `prod-ap-northeast-0`, stack `neatcloset2931`, Prometheus username3629559. 읽기query와쓰기remote-write주소는다르다. token은이폴더에저장하지않는다.

## 설치 전 조건

1. 2A이후정확한SHA가CI/배포로검증되어야한다. active-release/origin헤더와9080의release정보가일치하는지확인한다. public `/api/internal/metrics`는403이어야한다.
2. Grafana Cloud Access Policy는**이stack만, metrics:write만**허용한다. collectortoken에관리/로그/읽기권한을추가하지않는다. 만료기간을정하고만료전교체일을운영기록에남긴다. token생성은별도보안확인후수행한다.
3. 서버에는root:473,0440권한의token파일을둔다. 기본위치는 `.deploy-state/secrets/grafana-metrics-token`이다. token원문은명령인수·Git·공유출력에넣지않고사용자터미널의숨김입력으로입력한다. Compose local secret의uid/gid설정만으로host파일권한이바뀌지않는다.
4. `.env*`수정은필요없다. 다른token위치를사용할경우 `FILMOTT_GRAFANA_METRICS_TOKEN_FILE`을현재shell에주입한다. renderer와검증은자격값을요구하지않는다.

아래는**운영배포와collector기동이승인된뒤**실행할명령이다. 현재실행중인Nginx/app을재생성하지않도록`--no-deps alloy`만기동한다.

```sh
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring config --quiet
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring up -d --no-deps alloy
```

Cloud Explore에서 `up{job=~"filmott-process|filmott-release|filmott-collector"}`가각1인지확인하고,세메모리gauge와현재release를확인한다. Alloy UI의컴포넌트healthy만으로원격전송성공을판정하지않는다. `prometheus_remote_storage_queue_highest_sent_timestamp_seconds`의최신성및Cloud표본시각을확인한다. secret읽기실패/401은0건수집성공이아니다. 이미 실행 중인 collector의 설정을 바꿀 때는 아래 "수집 규칙을 바꾼 뒤 collector 재생성"을 따른다.

## 지표를 늘린 backend와 collector 설정의 적용 순서

collector는 재생성하기 전까지 시작할 때 읽은 설정을 계속 쓴다. 접두사 허용 이전 설정은 `sample_limit = 16`이고, 새 지표가 든 backend는 요청이 없어도 이 상한을 크게 넘는다(위 "예상 규모").

- 순서: **수집 설정 커밋 배포 → 아래 collector 재생성·확인 → 지표를 늘린 backend 배포.** 새 설정은 옛 backend(메모리 지표 3개)와 호환되므로 먼저 적용해도 공백이 없다.
- 순서를 지키지 못하면 새 backend가 active가 된 순간부터 collector를 재생성할 때까지 `filmott-process` scrape 전체가 실패한다. `up{job="filmott-process"}=0`이 되고 메모리 3종이 끊기며, `filmott-scrape-failed`(2분 뒤 warning)와 `filmott-telemetry-missing`(3분 뒤 critical) 알림이 울린다. release scrape는 영향이 없다. 재생성하면 다음 scrape(30초 안)부터 복구되며 그 사이 표본은 되살아나지 않는다.
- 롤백 제약: 새 backend가 떠 있는 동안 collector 설정만 옛 설정으로 되돌리면 같은 실패가 다시 난다. collector를 되돌려야 하면 backend를 지표 이전 버전으로 먼저 되돌리거나 collector를 중지한다(중지하면 위 누락 알림이 울린다).
- 이후 같은 규칙 안에서 지표를 늘릴 때는 이 순서가 필요 없다. 상한(1000)에 가까워지거나 규칙을 바꿀 때만 다시 이 순서를 따른다.

## 수집 규칙을 바꾼 뒤 collector 재생성

일반 배포는 Alloy를 재생성하지 않는다. 설정 파일 내용이 바뀌어도 Compose 설정은 같아서 `up -d`만으로는 새 설정을 읽지 않으므로 `--force-recreate`가 필요하다. `config.alloy`를 바꾼 커밋이 배포된 뒤 서버 저장소 루트에서 한 번 실행한다. WAL은 tmpfs라 재생성할 때 비워지고 1분 안팎의 그래프 공백이 생길 수 있다.

```sh
git log -1 --format=%H                                          # 배포된 SHA와 같아야 한다
grep -c 'filmott-process;(filmott_' ops/monitoring/config.alloy  # 1이면 접두사 허용 설정이다
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring config --quiet
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring up -d --no-deps --force-recreate alloy
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring ps alloy
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring logs --since 5m alloy
```

2분쯤 지나 Grafana Explore(Cloud Prometheus datasource)에서 확인한다.

| query | 기대 |
| --- | --- |
| `up{job=~"filmott-process\|filmott-release\|filmott-collector"}` | 세 job 모두 1 |
| `count by (job) ({service="filmott"})` | `filmott-process`가 새 지표 배포 전 6(메모리 3·`up`·scrape 사용량 2). 배포 후에는 위 "예상 규모"와 같고, label series를 시작 때 만들어 두므로 요청이 쌓여도 늘지 않는다 |
| `scrape_samples_scraped{job="filmott-process"} / scrape_sample_limit{job="filmott-process"}` | 0.6 미만. `scrape_sample_limit`이 1000이면 새 설정이 적용된 것이다 |
| `time() - prometheus_remote_storage_queue_highest_sent_timestamp_seconds{job="filmott-collector"}` | 60초 미만 |
| `increase(prometheus_remote_storage_samples_failed_total{job="filmott-collector"}[10m])` | 0 |
| `filmott_node_heap_used_bytes{job="filmott-process"}`, `filmott_active_release_info{job="filmott-release"}` | 기존처럼 값이 있다 |
| `count by (__name__) ({__name__=~"filmott_chat_.+"})` | 채팅 지표 배포 후 결과가 나온다 |

한도 초과는 로그로 진단하지 않는다. collector 로그 레벨이 warn이라 Alloy v1.20에서는 sample 한도 초과 메시지가 남지 않는다(integration 검사에서 확인). `up{job="filmott-process"} == 0`이면서 `scrape_samples_scraped{job="filmott-process"}`가 `scrape_sample_limit`보다 크면 sample 한도 초과다. 실패한 scrape도 실제 sample 수를 보고한다. `up=0`인데 sample 수가 한도 이하이거나 0이면 backend 응답 실패·timeout·body 한도 초과를 의심하고 응답을 직접 본다(운영 nginx 이미지의 BusyBox `wget`으로 확인한 형태).

```sh
docker compose --env-file .env -f docker-compose.prod.yml \
  exec -T nginx wget -T 10 -qO- http://127.0.0.1:9080/metrics | wc -lc
```

backend 지표를 되돌리거나 label 값을 줄이고, 상한을 올릴 때는 위 예산 계산을 다시 한다. 문제가 있으면 아래 "복구와 배포순서"의 명령으로 collector만 중지한다.

## 대시보드와 경고

실제Cloud Prometheus datasource UID를확인한뒤로컬artifact를생성한다.

```sh
node ops/monitoring/render.mjs --datasource 실제_DATASOURCE_UID --out /private/tmp/filmott-monitoring-render
```

- `dashboard.json`: Grafana Dashboards → New → Import에서JSON으로가져온다. 메모리,up,현재release,remote-write지연과공개API probe,채팅·cache·background작업·응답결과·재시작·TMDB호출수를표시한다. 공개probe미설정시해당panel은No data다. "앱 지표 sample 수 / scrape 한도"는 `filmott-process` 응답 sample 수를 `sample_limit` 대비 비율로 보여 준다. "채팅 응답 시간" 행은 단계별 p50/p90과 평균(어느 단계가 느린가), 요청→첫 글자·답변 호출→첫 글자·완료까지의 p50/p90, 결과별 건수와 failed·aborted 비율, 진행 중 요청과 답변 재시도를 보여 준다. 채팅은 하루 수십~수백 건이라 추이는 1시간 창 `increase`, 요약은 선택 기간 전체(`$__range`)로 계산하고, 요청이 없는 창의 분위수(NaN)는 비워 둔다. 표본이 수십 건 미만이면 p90은 참고만 한다. integration 검사는 이 query들이 실제 Prometheus에서 값을 내는지 확인한다.
- "cache·background·응답 결과·재시작·TMDB 호출" 행은 메모리 증가를 cache·작업량·오류·재시작과 같은 시간축에서 비교한다. 한 패널에서 가리킨 시각은 모든 패널에 함께 표시된다. 함께 늘었다는 것만으로 원인을 확정하지 않는다. `increase`를 쓰는 패널(background 실행 수, 끊긴 채팅의 분위수·건수, 응답 결과, TMDB 호출 수)의 공통 한계: 두 slot이 같은 series를 쓰므로 이전 slot으로 rollback하면 그 slot의 누적값 전체가 증가분으로 잡힐 수 있다.
  - cache: 크기 상한이 없는 `throttler`·`content_missing_detail`을 따로 그리고, 나머지 엔트리 수와 person cache의 직렬화 JSON byte 합(실제 heap 점유량과 다르다)을 옆에 둔다. 새 cache는 나머지 패널에 자동으로 나타나므로 상한이 없으면 `render.mjs`의 `unboundedCaches`에 넣는다.
  - background 작업: 실행 중 개수는 scrape 순간값이라 그 사이에 시작해 끝난 작업은 보이지 않는다. 1시간 창 패널에는 `failed`가 있던 작업만 나타나고, 선택 기간 합계에서는 `failed`가 0보다 크면 색이 바뀐다. `failed`는 작업 밖으로 던져진 예외와 작업이 `failed`로 분류한 실행만 센다. 작업 안에서 잡아 로그·Sentry로만 남긴 오류와 일부 항목이 실패한 batch는 `succeeded`다. 작업별 뜻은 다음과 같다.
    - `recommendation_metadata`·`ranking_metadata`: 추천 응답 뒤, 그리고 OTT 인기작·한국 TV 수집 뒤의 metadata 배치 캐싱. `failed`는 배치 시작 전 DB 조회가 실패할 때만 오르고, 항목별 실패는 `succeeded`에 묻힌다.
    - `content_detail_refresh`: 기한이 지난 작품 상세의 백그라운드 갱신. TMDB·저장 오류는 `failed`, 같은 작품이 이미 갱신 중이면 `skipped`다.
    - `ranking_korean_tv`: 한국 TV 수집 cron. 내부에서 오류를 모두 삼키므로 `failed`는 오르지 않는다.
    - `streaming_highlights`: OTT 인기작·공개 예정작 cron. 저장한 작품이 없으면 `failed`, 일부 목록만 실패하면 `succeeded`(Sentry로 보고), API 키가 없으면 `skipped`다.
    - `person_cache_cleanup`: 인물 cache 만료 정리 cron. 예외가 날 때만 `failed`다.
    - `refresh_token_cleanup`: 만료 refresh token 삭제 cron. DB 오류는 `failed`다.
  - 연결이 끊긴 채팅: 끊긴 뒤에도 처리 중인 요청 수, 처리가 끝나기까지의 p50/p90, 최근 1시간에 정리된 건수다. 정리된 건수가 적으면 p90은 참고만 한다.
  - 응답 결과: 10분 창의 결과별 건수와 전체 대비 `5xx`·`aborted` 비율이다. 읽는 법과 한계는 아래 "응답 실패 계층"을 따른다.
  - 재시작: active slot 프로세스가 떠 있는 시간과, 아래 "재시작 관측"의 재시작 query를 점으로 표시한다. 선만 꺾이고 점이 없으면 보통 slot 전환이다. 조회 기간이 길어 step이 창(재시작 5분, 응답 결과 10분)보다 커지면 그 사이의 변화가 빠질 수 있다.
  - TMDB 호출: `filmott_tmdb_requests_total{task,outcome}`은 TMDB로 실제로 보낸 HTTP 요청 수이고 재시도도 한 건씩 센다. "하루 호출 수"는 각 시각까지의 24시간 합계라, 지표를 처음 배포한 뒤 하루가 지나야 하루치가 된다. `task`는 요청 종류(`content_detail`·`person`·`search`·`discover`·`other`)이며 background 작업 이름과는 다른 목록이다. `content_detail`은 새 작품 저장과 오래된 작품 갱신을 합한 값이므로, 갱신만 보려면 `filmott_background_task_runs_total{task="content_detail_refresh"}`를 본다. 목록과 뜻은 `backend/src/integrations/tmdb/tmdb-request.ts`에 있다.
- `grafana-alerts.json`: Grafana file-provisioning형식이며**Cloud에파일을놓는방식으로적용할수없다**. Cloud UI에서동일query/threshold/for/NoData/Error/label을입력하거나현재지원되는alerting API로변환해적용한다. 로컬Grafana검사는이파일을실제provisioning해해석과평가를검증한다.
- `prometheus-rules.json`: 동일정의에서만든PromQL검증용파일. Cloud alert설치를대신하지않는다.
- 기본artifact는알림을paused로만든다. 실제수집·수신contact point를확인한뒤`--enable-alerts`로생성하거나UI에서명시적으로활성화한다. 공개probe가준비되면`--with-synthetic`으로공개API규칙을추가한다.
- heap>80% 10분warning,>90% 5분critical;active scrape실패2분warning;필수메모리/release값3분누락critical. 데이터가비면heap0/정상으로표시하지않고Grafana NoData와별도누락경고로구분한다. 데이터소스오류는Alerting이다. RSS절대경고는실제기준선확보후정한다.
- 알림은초기이메일,필요시Discord채널Webhook을추가한다. contact point시험알림과실제규칙발화/복구수신은서로다른검증으로기록한다. 이레포에는수신주소/Webhook을포함하지않는다.

## 재시작 관측

`filmott_process_start_time_seconds`(label 없는 gauge)는 backend Node 프로세스가 시작된 Unix 시각(초)이다. 프로세스가 살아 있는 동안 바뀌지 않는다. scrape는 Nginx 9080이 가리키는 **active slot의 backend만** 보므로 값이 바뀌는 이유는 둘이다.

- slot·sha가 그대로인데 바뀜: active backend 프로세스가 다시 시작됐다(crash·OOM·`docker restart`·컨테이너 재생성·host 재부팅). 직전 heap/RSS 추이로 메모리 문제인지 짐작할 수 있으나 이 값만으로 원인을 확정하지 않는다.
- slot이 함께 바뀜: blue-green 전환(배포 또는 rollback)이다. 새 slot은 전환 전에 떠 있으므로 값은 전환 시각이 아니라 그 slot의 시작 시각이고, 이전 slot으로 돌아가면 값이 **작아질 수 있다**.

```promql
# 시작 시각이 바뀜(재시작 또는 slot 전환)
changes(filmott_process_start_time_seconds{job="filmott-process"}[5m]) > 0
# 같은 release 안에서 바뀜 = 재시작
changes(filmott_process_start_time_seconds{job="filmott-process"}[5m] offset 1m) > 0
  unless on() (count(count_over_time(filmott_active_release_info{job="filmott-release"}[7m])) > 1)
# 현재 프로세스가 떠 있는 시간(초)
time() - filmott_process_start_time_seconds{job="filmott-process"}
```

`count_over_time` 결과의 series 수는 구간 안에 나타난 slot·sha 조합 수라 1보다 크면 전환이 있었다. 두 지표는 별도 scrape라 전환을 최대 한 주기(30초) 어긋나게 볼 수 있다. 그래서 release 구간을 앞뒤로 1분씩 넓게 잡아, 어긋난 동안 배포를 재시작으로 잘못 읽지 않게 한다. 대신 재시작은 1분 늦게 보인다.

이 query가 놓치거나 틀리는 경우:

- inactive slot의 재시작은 보이지 않는다. 전환 전후 몇 분 안에 일어난 재시작은 전환으로 가려진다.
- 30초 scrape 사이에 여러 번 재시작하면 한 번으로 센다. 뜨자마자 죽기를 되풀이해 scrape가 한 번도 성공하지 못하면 값이 아예 없으므로 `up{job="filmott-process"}=0`으로 본다.
- 중단이 5분 가까이 또는 그 이상 이어지면 이전 값이 구간에서 빠져 `changes`가 0이다. 긴 중단 뒤에는 떠 있는 시간을 본다. 그래프의 step이 5분보다 크면 그 사이 변화도 빠진다.
- release scrape가 전환 전후로 실패해 한쪽 slot·sha만 남으면 전환을 재시작으로 잘못 읽는다.
- 전환 직후 배포 검증이 실패해 30초 안에 원래 slot으로 rollback하면, release scrape는 새 slot을 한 번도 보지 못하고 process scrape만 새 slot의 시작 시각을 볼 수 있다. 이때는 실패한 배포가 재시작으로 보이므로 배포 기록을 함께 확인한다.

## 응답 실패 계층

`filmott_http_responses_total{outcome="2xx|3xx|4xx|5xx|aborted"}`는 backend가 처리한 HTTP 응답 수다. 응답이 끝날 때 한 번 세며, 채팅 SSE처럼 오래 열린 응답도 닫힐 때 센다. 수집 전제는 위 "수집과 예산"과 같다: `filmott_` 접두사와 `outcome` label을 허용하고 상한이 1000인 collector 설정이 적용돼 있어야 한다.

- `2xx`~`5xx`: 끝까지 보낸 응답의 상태 class. CORS preflight, body parser 오류(400/413), prefix 밖 404도 들어간다. 채팅은 시작할 때 200이 정해지므로 stream 도중의 실패도 `2xx`다. 채팅 실패는 채팅 지표의 `outcome`으로 본다.
- `aborted`: 응답을 끝내기 전에 연결이 닫힘. 요청한 쪽의 취소(브라우저 이동, 채팅 중단 등)와 Nginx `proxy_read_timeout`(일반 `/api/` 30초, `/api/chat/` 300초) 초과가 섞이며 둘을 구분하지 못한다. 외부 요청의 취소는 Cloudflare가 origin 연결까지 전달할 때만 여기에 잡히며, 전달하는지는 확인하지 않았다.
- 함께 세는 요청: Nginx를 지난 요청, frontend SSR의 직접 호출, 컨테이너 healthcheck(30초마다)와 외부 probe(60초마다)의 `GET /api/`. 방문자가 없어도 `2xx`가 분당 3건쯤 늘므로, 요청이 적은 시간대의 오류 비율은 실제보다 낮게 보인다. 내부 metrics scrape는 세지 않는다.
- 세지 못하는 응답: Nginx가 만든 응답(502/504, 403 등)과 Cloudflare 52x, Node가 앱에 넘기기 전에 거절한 응답(요청 줄·header 파싱 오류 400, header 크기 초과 431, header 수신 시간 초과 408), 처리 중이거나 프로세스가 죽으며 끊긴 요청.
- 증감은 `increase(filmott_http_responses_total{job="filmott-process",outcome="5xx"}[10m])`처럼 본다. slot이 바뀌면 counter가 그 slot의 누적값으로 바뀌고 값이 작아졌으면 reset으로 읽혀 `increase`가 실제보다 커진다. 새 slot은 전환 전까지 쌓인 healthcheck 등이라 작지만, 이전 slot으로 rollback하면 크게 튈 수 있다. 시작 시각이 바뀐 구간의 급증은 전환부터 의심한다.

외부 probe가 실패할 때 어느 계층부터 볼지 정하는 표다. 추정 규칙이며 원인을 확정하지 않는다. `up`은 job별 값이고, 지표는 30초마다 오므로 1~2분을 함께 본다.

| `up` process | `up` release | backend 응답 | 먼저 볼 곳 |
| --- | --- | --- | --- |
| 1 | 1 | `5xx` 증가 | backend(앱·DB·외부 API) |
| 1 | 1 | `5xx` 없이 `aborted` 증가 | backend 지연 가능. 요청한 쪽의 취소이거나 Nginx timeout이다 |
| 1 | 1 | 둘 다 그대로 | backend 앞단: Nginx 443 경로·인증서·Cloudflare·인터넷 구간, 또는 probe 자체. backend 지연도 이렇게 보일 수 있다(아래) |
| 0 | 1 | 표본 없음 | backend 중단·재시작이나 Nginx→backend 연결. 재시작은 위 시작 시각으로 확인한다. 연결은 되지만 계측이 실패(503)하거나 5초 안에 답하지 못하거나 sample 상한을 넘어도 0이다 |
| 0 | 0 | 표본 없음 | Nginx 중단 또는 collector→Nginx 내부 network |
| 표본 없음 | 표본 없음 | 표본 없음 | host 전체, collector, Cloud 전송. 이때 `up`은 0이 되지 않고 표본이 끊긴다 |

backend 지연은 표만으로 가르지 못할 수 있다. probe는 10초에 실패하지만, 그 취소가 origin까지 전달되지 않으면 10~30초 걸려 끝난 응답은 `2xx`로 세고 30초 넘게 멈춘 응답은 Nginx가 504를 내며 `aborted`가 된다. 컨테이너 healthcheck는 5초 제한으로 backend를 직접 부르므로, `GET /api/`까지 5초 넘게 느려지면 30초마다 `aborted`가 먼저 늘 수 있다. 이 문단은 설정을 읽고 추정한 것이며 실행으로 확인하지 않았다.

probe는 성공하는데 `up` process만 0이면 서비스는 응답하고 계측만 실패한 것이다. 마지막 행에서 probe가 성공하면 host는 살아 있으므로 collector나 전송 문제다.

`https://filmott.kr/api/` 응답에 `X-Filmott-Slot` header가 있으면 origin Nginx를 지난 응답이다. header가 없다는 것만으로 Cloudflare가 원인이라고 판단하지 않는다. 연결 실패·timeout이면 header 자체를 받지 못하고, 정적 파일과 redirect처럼 origin Nginx가 이 header를 붙이지 않는 응답도 있다.

## 공개 API probe

Grafana Synthetic Monitoring에서HTTP검사1개를만든다. job label은 `filmott-public-api`,URL `https://filmott.kr/api/`,GET,timeout10초,주기60초,public probe1곳이다.가능하면한국사용자와가까운공개probe를선택하고실제위치를기록한다. 성공조건은HTTP200와본문 `Hello World!` 일치다. DB/TMDB/AI업무성공을의미하지않는다.

한달31일기준44,640 executions(1분이내실행),계정의Free100k한도내다. synthetics가생성하는series/log사용량도UI예상치와총사용량에서확인한다. URL에는개인정보/query/token을추가하지않는다. API실패3분경고와복구를격리대상에서시험한후운영대상을켜며,운영API를고의로장애내지않는다.

## 복구와배포순서

collector오류가앱요청경로를막지않도록애플리케이션depends_on에Alloy를넣지않았다. 문제시다음명령으로collector만중지한다.

```sh
docker compose --env-file .env -f docker-compose.prod.yml \
  -f ops/monitoring/compose.yml --profile monitoring stop alloy
```

앱·Nginx는기존검증된blue-green rollback/reload절차를따른다. 일반배포는monitoring overlay를읽지않으므로Alloy설정변경후에는명시적으로collector만재생성해야한다. 구성을readonly bind mount한상태에서Git checkout으로inode가바뀔수있어hot reload에의존하지않는다. 기본배포에서orphan경고가나더라도`--remove-orphans`로Alloy를제거하지않는다. rollback으로2A이전이미지로돌아가면계측404가나올수있으며이때수집누락경고는정상적인관측이다.

## 쿼리 통계(pg_stat_statements)

`docker-compose.prod.yml`의 postgres `command`가 모듈을 올린다. 일반 배포는 postgres를 재생성하지 않으므로 아래 절차로 한 번 재시작해야 적용된다. 배포한 뒤 재시작하기 전에는 `init-ssl.sh`나 `--no-deps` 없는 `compose up`을 실행하지 않는다. backend가 postgres에 의존하므로 backend만 지정해도 postgres가 재생성될 수 있다.

서버 저장소 루트에서 **승인받은 뒤** 순서대로 실행하고, 기대와 다르면 멈춘다. 접속이 끊겨도 재시작이 이어지도록 `tmux` 안에서 실행한다. extension과 role은 앱 schema가 아니므로 migration이 아니라 `postgres` DB에 만든다. role은 `pg_dump` 백업에 들어가지 않아 DB를 다시 구축하면 3단계도 다시 한다.

### 1. 사전 확인과 격리 리허설

```sh
C=filmott-postgres-1
IMG="$(docker inspect -f '{{.Image}}' "$C")"
[ "$IMG" = "$(docker image inspect -f '{{.Id}}' filmott-postgres:latest)" ] && echo same   # same이 아니면 재생성 때 image가 바뀐다
docker exec "$C" sh -c 'ls "$(pg_config --pkglibdir)"/pg_stat_statements.so'
docker exec "$C" sh -c 'psql -X -U "$POSTGRES_USER" -d postgres -Atc "select type, auth_method from pg_hba_file_rules"'   # local은 trust, 마지막 host는 scram-sha-256
df -h /home/ubuntu/backups /var/lib/docker   # 여유가 10GiB + DB 크기의 2배 이상
```

새 dump를 같은 image의 일회용 컨테이너에 복원하고, 그 컨테이너가 새 설정으로 뜨는지 함께 확인한다. dump는 7일 정리에 지워지지 않는 이름으로 따로 남긴다.

```sh
DUMP="/home/ubuntu/backups/pre_pgss_$(date -u +%Y%m%dT%H%M%SZ).dump"
bash scripts/backup-db.sh && cp -v "$(ls -t /home/ubuntu/backups/backup_*.dump | head -n 1)" "$DUMP"   # 원본 이름이 방금 시각이어야 한다. 백업이 실패하면 멈춘다
R="filmott-pgss-rehearsal-$(date -u +%Y%m%d%H%M%S)"
docker run -d --name "$R" --network none --cpus 2 --memory 4g --shm-size 1g \
  -e POSTGRES_HOST_AUTH_METHOD=trust -v "$R":/var/lib/postgresql -v "$DUMP":/restore.dump:ro \
  "$IMG" postgres -c shared_buffers=512MB -c maintenance_work_mem=512MB \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.max=10000
until docker exec "$R" pg_isready -q -h 127.0.0.1; do sleep 1; done   # 1분 넘게 걸리면 중단하고 docker logs "$R"를 본다
docker exec "$R" createdb -U postgres restore_check
docker exec "$R" pg_restore -U postgres -d restore_check --exit-on-error --no-owner --no-privileges /restore.dump; echo "restore=$?"
docker exec "$R" psql -X -U postgres -d restore_check -Atc 'select (select count(*) from migrations), (select count(*) from contents), (select extversion from pg_extension where extname = $$vector$$)'
docker exec "$R" psql -X -U postgres -d postgres -c 'create extension pg_stat_statements' -c 'select count(*) from pg_stat_statements(false)'
docker rm -f "$R" && docker volume rm "$R"   # 확인이 끝난 뒤 이 리허설 자원만 지운다
```

### 2. 재시작

롤백 파일은 재시작 **전에** 실행 중인 컨테이너에서 만든다. 이미 파일이 있으면 앞서 만든 것이니 다시 만들지 말고 아래 두 `grep`으로 확인만 한다.

```sh
C=filmott-postgres-1
ROLLBACK=/home/ubuntu/backups/filmott-pgss-rollback.yml
(umask 077; set -C; CMD="$(docker inspect -f '{{json .Config.Cmd}}' "$C")" && printf 'services:\n  postgres:\n    command: %s\n' "$CMD" > "$ROLLBACK")   # 이미 있으면 덮어쓰지 않고 실패한다
grep -c shared_buffers=6GB "$ROLLBACK"         # 1. 0이면 기존 설정이 빠진 파일이므로 쓰지 않는다
grep -c shared_preload_libraries "$ROLLBACK"   # 0
docker compose --env-file .env -f docker-compose.prod.yml -f "$ROLLBACK" config --quiet; echo "config=$?"
docker compose --env-file .env -f docker-compose.prod.yml --dry-run up -d --no-deps --no-build postgres   # postgres 하나만 Recreate
docker exec "$C" sh -c 'psql -X -U "$POSTGRES_USER" -d postgres -c "select max(now() - xact_start) from pg_stat_activity where pid <> pg_backend_pid()" -c checkpoint'
```

backend cron(KST 03:00, 05:30, 07:00), 서버 cron, 진행 중인 배포를 피한다. 재시작하는 동안 DB를 쓰는 요청은 실패한다. `--no-build`를 빼면 PostgreSQL minor와 pgvector가 함께 바뀔 수 있다.

```sh
flock -w 60 /var/lock/filmott-ops.lock \
  docker compose --env-file .env -f docker-compose.prod.yml up -d --no-deps --no-build -t 120 --wait postgres; echo "up=$?"
```

### 3. 검증과 extension·role 생성

```sh
docker inspect -f '{{.State.Health.Status}} restarts={{.RestartCount}} image={{.Image}}' "$C"   # healthy, 0, 이전과 같은 image
docker logs --since 10m "$C" 2>&1 | grep -E 'FATAL|PANIC|ready to accept|shut down|recovery'     # 전체 로그는 쿼리 값이 있을 수 있어 공유하지 않는다
# ready to accept connections가 있고 PANIC·recovery·not properly shut down이 없어야 한다. 기동 직후의 'the database system is starting up' FATAL은 정상이다
docker exec -i "$C" sh -c 'psql -X -1 -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres' <<'SQL'
CREATE EXTENSION pg_stat_statements;
CREATE ROLE filmott_stats LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 2;
GRANT pg_read_all_stats TO filmott_stats;
ALTER ROLE filmott_stats SET default_transaction_read_only = on;
ALTER ROLE filmott_stats SET statement_timeout = '15s';
ALTER ROLE filmott_stats SET lock_timeout = '2s';
SQL
docker exec "$C" psql -X -U filmott_stats -d postgres -c 'show pg_stat_statements.max' -c 'select dealloc, stats_reset from pg_stat_statements_info'
docker exec "$C" sh -c 'psql -X -U filmott_stats -d "$POSTGRES_DB" -c "select count(*) from users"'   # permission denied여야 한다
```

`filmott_stats`에는 비밀번호를 만들지 않는다. 네트워크로는 로그인할 수 없고 컨테이너 안에서만 쓴다. 이어서 https://filmott.kr 200, DB를 쓰는 랭킹·상세 조회, 추천 또는 채팅 1회, backend 로그에 연결 오류가 이어지지 않는지, `bash scripts/backup-db.sh` 성공을 확인한다.

### 4. snapshot

```sh
bash scripts/export-pgss-snapshot.sh   # meta·stats. query text도 필요할 때만 --with-query-text를 붙인다
```

- `/home/ubuntu/pgss-snapshots`(700)에 600 파일로 저장한다. query text에는 utility 문장의 literal이 남을 수 있으므로 서버 밖으로 옮기지 않는다. 비밀번호가 든 SQL을 직접 실행하지 않는다.
- 두 snapshot은 `(userid, dbid, toplevel, queryid)`와 `stats_since`가 같은 행만 뺀다. 평균은 `Δtotal_exec_time / Δcalls`이고 min·max·stddev는 빼지 않는다. `stats_reset`이 바뀌었거나 `dealloc`이 늘었으면 비교 불완전으로 표시한다. 수집을 껐거나 `postmaster_start_time`이 바뀐 구간은 호출량 비교에 쓰지 않는다. `pg_stat_statements_reset()`은 실행하지 않는다.
- 같은 쿼리도 여러 행으로 나뉠 수 있다. `IN ($1,$2,…)`는 길이가 달라도(2개 이상) 합쳐지지만, 목록 뒤에 다른 parameter가 있거나 여러 행을 넣는 `INSERT … VALUES`면 개수마다 다른 행이 된다. `meta`의 `entry_count`가 `max`에 가까워지는지 본다.

### 5. 롤백

부하가 의심되면 재시작 없이 수집만 끈다. 다시 켤 때는 `ALTER SYSTEM RESET pg_stat_statements.track;`과 `SELECT pg_reload_conf();`를 실행한다.

```sh
docker exec -i "$C" sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres' <<'SQL'
ALTER SYSTEM SET pg_stat_statements.track = 'none';
SELECT pg_reload_conf();
SQL
```

기동에 실패하거나 모듈을 내려야 하면 이전 `command`로 재생성한다. 데이터 volume은 그대로다.

```sh
ROLLBACK=/home/ubuntu/backups/filmott-pgss-rollback.yml
grep -c shared_buffers=6GB "$ROLLBACK" &&   # 1
flock -w 60 /var/lock/filmott-ops.lock \
  docker compose --env-file .env -f docker-compose.prod.yml -f "$ROLLBACK" up -d --no-deps --no-build -t 120 --wait postgres; echo "up=$?"
```

그 뒤 compose 변경을 revert해 배포한다. 배포 전에 롤백 파일 없이 postgres나 backend를 `up`하면(`--no-deps` 없이) 새 설정으로 다시 바뀐다. 완전히 제거하려면 `postgres` DB에서 `ALTER SYSTEM RESET pg_stat_statements.track`, `DROP EXTENSION pg_stat_statements`, `DROP ROLE filmott_stats`를 각각 실행한다.

## 로컬 검증

```sh
node ops/monitoring/render.mjs --datasource filmott-prometheus --out /private/tmp/filmott-monitoring-render
node ops/monitoring/test/rules-test.mjs /private/tmp/filmott-monitoring-render
docker run --rm --network none -v /private/tmp/filmott-monitoring-render:/data:ro \
  -w /data --entrypoint /bin/promtool prom/prometheus:v3.13.3 test rules rule-tests.json
python3 ops/monitoring/test/integration.py
```

integration검사는임시Docker network/컨테이너와localhost전용port를사용하고종료시본인이만든자원만정리한다. 실제Alloy/Nginx/Prometheus/Grafana를실행하며backend/API수치는의도적fixture다. 허용 범위 검사는 histogram(`le`)·허용 label 통과, `filmott_` 밖 지표·허용하지 않은 label 값·release 위조 차단, label 충돌 결과, `sample_limit` 경계(같으면 통과·1개 초과면 `up=0`)를 실제 Alloy로 확인한다. 대시보드 검사는 fixture의 cache·task·outcome 값을 backend 소스의 고정 목록과, 전체 sample 수를 위 "예상 규모"와 비교한 뒤 cache·background·응답 결과·재시작·TMDB 호출 행의 모든 query가 그 series를 빠짐없이 내는지 본다. 재시작 query는 1분 늦게 값을 내므로 이 검사에만 1분 남짓 걸린다. 빠른transport검사는scrape2초/timeout1초,Grafana전송검사는critical대기0초/평가10초로단축한다. 실제30초scrape와5/10분경고지속시간의완료를이실습으로주장하지않으며원래시간조건은promtool로검증한다. Cloud계정수집과사용자이메일/Discord수신은운영연결후별도확인한다.

공식근거: [Alloy remote-write](https://grafana.com/docs/alloy/latest/reference/components/prometheus/prometheus.remote_write/), [Grafana alert파일](https://grafana.com/docs/grafana/latest/alerting/set-up/provision-alerting-resources/file-provisioning/), [Grafana Free](https://grafana.com/pricing/).
