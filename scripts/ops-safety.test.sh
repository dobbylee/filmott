#!/usr/bin/env bash

set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
test_root="$(mktemp -d)"

cleanup() {
  rm -f \
    "${test_root}/init/certbot/conf/live/filmott.kr/fullchain.pem" \
    "${test_root}/init/ops.lock" \
    "${test_root}/backup.lock" \
    "${test_root}/verify.lock"
  rm -f "${test_root}"/backup-order-* 2>/dev/null || true
  rm -f \
    "${test_root}"/pgss/*.csv \
    "${test_root}"/pgss/*.part \
    "${test_root}/pgss-docker-args" 2>/dev/null || true
  rmdir \
    "${test_root}/init/certbot/conf/live/filmott.kr" \
    "${test_root}/init/certbot/conf/live" \
    "${test_root}/init/certbot/conf" \
    "${test_root}/init/certbot" \
    "${test_root}/init" \
    "${test_root}/backups" \
    "${test_root}/pgss" \
    "${test_root}/pgss-open" \
    "$test_root" 2>/dev/null || true
}
trap cleanup EXIT

flock() {
  echo '__flock_called__'
  return 0
}

run_verify() {
  local production_db="$1"
  local verify_db="$2"

  (
    export BACKUP_DIR="${test_root}/backups"
    export FILMOTT_OPS_LOCK_FILE="${test_root}/verify.lock"
    export POSTGRES_DB="$production_db"
    export POSTGRES_VERIFY_DB="$verify_db"
    source "${repo_root}/scripts/verify-db-backup.sh"
  ) 2>&1
}

mkdir -p "${test_root}/backups"

run_backup_preflight() (
  local mock_available_kb="$1"
  local required_mb="$2"
  local order_file="${test_root}/backup-order-${mock_available_kb}-${required_mb}"

  : > "$order_file"

  export BACKUP_DIR="${test_root}/backups"
  export FILMOTT_BACKUP_CONFIG_FILE="${test_root}/missing-backup.env"
  export FILMOTT_BACKUP_MIN_FREE_MB="$required_mb"
  export FILMOTT_OPS_LOCK_FILE="${test_root}/backup.lock"
  flock() {
    printf 'flock\n' >> "$order_file"
    return 0
  }
  df() {
    printf 'df\n' >> "$order_file"
    printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n'
    printf '/dev/test 100000 1 %s 1%% /test\n' "$mock_available_kb"
  }
  docker() {
    if [ "${3:-}" = pg_dump ]; then
      printf 'pg_dump\n' >> "$order_file"
    fi
    echo '__backup_docker_called__'
    return 99
  }
  source "${repo_root}/scripts/backup-db.sh"
) 2>&1

set +e
backup_below_output="$(run_backup_preflight 10239 10)"
backup_below_status=$?
backup_exact_output="$(run_backup_preflight 10240 10)"
backup_exact_status=$?
backup_invalid_result_output="$(run_backup_preflight invalid 10)"
backup_invalid_result_status=$?
backup_invalid_override_output="$(run_backup_preflight 10240 invalid)"
backup_invalid_override_status=$?
backup_overflow_override_output="$(run_backup_preflight 10240 18014398509481984)"
backup_overflow_override_status=$?
set -e

if [ "$backup_below_status" -eq 0 ] ||
  [[ "$backup_below_output" != *'Insufficient backup disk headroom'* ]] ||
  [[ "$backup_below_output" == *'__backup_docker_called__'* ]]; then
  echo 'DB backup이 부족한 disk headroom에서 fail-closed하지 않았습니다.' >&2
  exit 1
fi
if [ "$backup_exact_status" -eq 0 ] ||
  [[ "$backup_exact_output" != *'__backup_docker_called__'* ]] ||
  [ "$(<"${test_root}/backup-order-10240-10")" != $'flock\ndf\npg_dump' ]; then
  echo 'DB backup이 정확한 disk headroom 경계값을 허용하지 않았습니다.' >&2
  exit 1
fi
if [ "$backup_invalid_result_status" -eq 0 ] ||
  [[ "$backup_invalid_result_output" != *'Invalid backup disk headroom result'* ]] ||
  [[ "$backup_invalid_result_output" == *'__backup_docker_called__'* ]]; then
  echo 'DB backup이 잘못된 df 결과를 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$backup_invalid_override_status" -eq 0 ] ||
  [[ "$backup_invalid_override_output" != *'Invalid FILMOTT_BACKUP_MIN_FREE_MB'* ]] ||
  [[ "$backup_invalid_override_output" == *'__backup_docker_called__'* ]]; then
  echo 'DB backup이 잘못된 disk headroom override를 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$backup_overflow_override_status" -eq 0 ] ||
  [[ "$backup_overflow_override_output" != *'FILMOTT_BACKUP_MIN_FREE_MB is too large'* ]] ||
  [[ "$backup_overflow_override_output" == *'__backup_docker_called__'* ]]; then
  echo 'DB backup이 overflow 가능한 disk headroom override를 거부하지 않았습니다.' >&2
  exit 1
fi

set +e
same_db_output="$(run_verify filmott_restore_verify filmott_restore_verify)"
same_db_status=$?
invalid_name_output="$(run_verify filmott filmott-restore-verify)"
invalid_name_status=$?
safe_name_output="$(run_verify filmott filmott_restore_verify)"
safe_name_status=$?
set -e

if [ "$same_db_status" -eq 0 ] ||
  [[ "$same_db_output" != *'복원 검증 DB는 운영 DB와 달라야 합니다'* ]]; then
  echo '운영 DB와 같은 이름을 복원 검증이 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$invalid_name_status" -eq 0 ] ||
  [[ "$invalid_name_output" != *'안전한 PostgreSQL identifier'* ]]; then
  echo '안전하지 않은 복원 DB 이름을 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$safe_name_status" -eq 0 ] ||
  [[ "$safe_name_output" != *'복원 검증에 사용할 백업이 없습니다'* ]]; then
  echo 'restore_verify 전용 이름이 안전성 검사를 통과하지 못했습니다.' >&2
  exit 1
fi

pgss_dir="${test_root}/pgss"
pgss_docker_args="${test_root}/pgss-docker-args"

run_pgss_snapshot() (
  local output_dir="$1"
  local fail_pattern="$2"
  shift 2

  : > "$pgss_docker_args"
  unset POSTGRES_CONTAINER PGSS_USER PGSS_DB
  export PGSS_SNAPSHOT_DIR="$output_dir"
  docker() {
    printf '%s\n' "$*" >> "$pgss_docker_args"
    if [ -n "$fail_pattern" ] && [[ "$*" == *"$fail_pattern"* ]]; then
      return 99
    fi
    echo '__pgss_row__'
  }
  source "${repo_root}/scripts/export-pgss-snapshot.sh" "$@"
) 2>&1

pgss_files() {
  find "$pgss_dir" -type f -name "$1" | wc -l | tr -d ' '
}

mkdir -m 755 "${test_root}/pgss-open"
set +e
pgss_option_output="$(run_pgss_snapshot "$pgss_dir" '' --reset)"
pgss_option_status=$?
pgss_option_args="$(<"$pgss_docker_args")"
pgss_open_output="$(run_pgss_snapshot "${test_root}/pgss-open" '')"
pgss_open_status=$?
pgss_open_args="$(<"$pgss_docker_args")"
pgss_failed_output="$(run_pgss_snapshot "$pgss_dir" 'pg_stat_statements(false)) TO STDOUT')"
pgss_failed_status=$?
pgss_failed_files="$(pgss_files '*')"
pgss_default_output="$(run_pgss_snapshot "$pgss_dir" '')"
pgss_default_status=$?
pgss_default_args="$(<"$pgss_docker_args")"
set -e

if [ "$pgss_option_status" -eq 0 ] || [ -n "$pgss_option_args" ] ||
  [[ "$pgss_option_output" != *'사용법'* ]]; then
  echo 'pgss snapshot이 모르는 옵션을 DB 접속 전에 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$pgss_open_status" -eq 0 ] || [ -n "$pgss_open_args" ] ||
  [[ "$pgss_open_output" != *'권한이 700이어야 합니다'* ]]; then
  echo 'pgss snapshot이 다른 사용자가 읽을 수 있는 디렉터리를 거부하지 않았습니다.' >&2
  exit 1
fi
if [ "$pgss_failed_status" -eq 0 ] || [ "$pgss_failed_files" -ne 0 ]; then
  echo "pgss snapshot이 실패한 뒤 불완전한 파일을 남겼습니다: ${pgss_failed_output}" >&2
  exit 1
fi
if [ "$pgss_default_status" -ne 0 ] ||
  [ "$(pgss_files 'pgss_*_meta.csv')" -ne 1 ] ||
  [ "$(pgss_files 'pgss_*_stats.csv')" -ne 1 ] ||
  [ "$(pgss_files '*')" -ne 2 ] ||
  [[ "$pgss_default_output" == *'__pgss_row__'* ]]; then
  echo "pgss snapshot 기본 실행이 meta·stats 파일만 만들지 않았습니다: ${pgss_default_output}" >&2
  exit 1
fi
if [ -z "$(find "$pgss_dir" -maxdepth 0 -perm 700)" ] ||
  [ -n "$(find "$pgss_dir" -type f ! -perm 600)" ]; then
  echo 'pgss snapshot의 디렉터리 700·파일 600 권한이 지켜지지 않았습니다.' >&2
  exit 1
fi
if [[ "$pgss_default_args" != *'filmott-postgres-1 psql '*'-U filmott_stats -d postgres '* ]] ||
  [[ "$pgss_default_args" != *'default_transaction_read_only=on'* ]] ||
  [[ "$pgss_default_args" != *'SELECT * FROM pg_stat_statements(false)'* ]] ||
  [[ "$pgss_default_args" == *'pg_stat_statements(true)'* ]]; then
  echo 'pgss snapshot 기본 실행이 최소 권한 role과 query text 제외 조회를 쓰지 않았습니다.' >&2
  exit 1
fi

rm -f "$pgss_dir"/*.csv
pgss_text_output="$(run_pgss_snapshot "$pgss_dir" '' --with-query-text)"
if [ "$(pgss_files 'pgss_*_querytext.csv')" -ne 1 ] ||
  [ "$(pgss_files '*')" -ne 3 ] ||
  [ -n "$(find "$pgss_dir" -type f ! -perm 600)" ] ||
  [[ "$pgss_text_output" == *'__pgss_row__'* ]]; then
  echo 'pgss snapshot이 옵션으로 요청한 query text를 600 파일로만 저장하지 않았습니다.' >&2
  exit 1
fi
if grep -qi 'reset *(' "${repo_root}/scripts/export-pgss-snapshot.sh"; then
  echo 'pgss snapshot이 누적 통계를 초기화합니다.' >&2
  exit 1
fi

docker() {
  echo '__docker_should_not_run__'
  return 99
}
openssl() {
  echo '__openssl_should_not_run__'
  return 99
}

mkdir -p "${test_root}/init/certbot/conf/live/filmott.kr"
: > "${test_root}/init/certbot/conf/live/filmott.kr/fullchain.pem"

set +e
init_output="$({
  cd "${test_root}/init"
  export FILMOTT_OPS_LOCK_FILE="${test_root}/init/ops.lock"
  source "${repo_root}/scripts/init-ssl.sh" filmott.kr admin@filmott.kr
} 2>&1)"
init_status=$?
set -e

if [ "$init_status" -eq 0 ] ||
  [[ "$init_output" != *'__flock_called__'* ]] ||
  [[ "$init_output" != *'기존 인증서가 있어 초기 발급을 중단합니다'* ]] ||
  [[ "$init_output" == *'__docker_should_not_run__'* ]] ||
  [[ "$init_output" == *'__openssl_should_not_run__'* ]]; then
  echo 'SSL 초기 발급의 lock 이후 기존 인증서 보호 검증이 실패했습니다.' >&2
  exit 1
fi

deploy_workflow="$(<"${repo_root}/.github/workflows/deploy.yml")"
for required_fragment in \
  'workflow_dispatch:' \
  "vars.FILMOTT_BLUE_GREEN_READY == '1'" \
  'actions: read' \
  'No successful CI run for ${VERIFY_SHA}' \
  'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main' \
  'git cat-file -e "${DEPLOY_SHA}^{commit}"' \
  'git show "${DEPLOY_SHA}:scripts/deploy-blue-green.sh" > "$deploy_script"' \
  'command_timeout: 45m' \
  'envs: DEPLOY_SHA,FILMOTT_REQUIRE_SSE_SMOKE,FILMOTT_REQUIRE_CUTOVER' \
  'FILMOTT_REPO_ROOT="$PWD" bash "$deploy_script" deploy "$DEPLOY_SHA"'; do
  if [[ "$deploy_workflow" != *"$required_fragment"* ]]; then
    echo "검증된 SHA의 blue-green 스크립트 실행 계약이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done

production_compose="$(<"${repo_root}/docker-compose.prod.yml")"
for required_fragment in \
  'x-json-logging: &json-logging' \
  'driver: json-file' \
  "max-size: '20m'" \
  "max-file: '5'"; do
  if [[ "$production_compose" != *"$required_fragment"* ]]; then
    echo "Production Compose log rotation 계약이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done
if [ "$(grep -c 'logging: \*json-logging' "${repo_root}/docker-compose.prod.yml")" -ne 4 ]; then
  echo 'Production Compose 장기 실행 서비스의 log rotation 상속 범위가 달라졌습니다.' >&2
  exit 1
fi

for required_fragment in \
  $'      - -c\n      - shared_preload_libraries=pg_stat_statements\n' \
  $'      - -c\n      - pg_stat_statements.max=10000\n' \
  $'\n    stop_grace_period: 2m\n'; do
  if [[ "$production_compose" != *"$required_fragment"* ]]; then
    echo "Production PostgreSQL 쿼리 통계 설정이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done
# command-line 값은 ALTER SYSTEM보다 우선하므로, 넣으면 재시작 없이 수집을 끌 수 없다.
for forbidden_fragment in \
  'pg_stat_statements.track' \
  'track_io_timing'; do
  if [[ "$production_compose" == *"$forbidden_fragment"* ]]; then
    echo "Production PostgreSQL command에 넣지 않기로 한 설정이 있습니다: ${forbidden_fragment}" >&2
    exit 1
  fi
done

nginx_config="$(<"${repo_root}/nginx/nginx.conf")"
bash "${repo_root}/scripts/nginx-checkout.test.sh"
for required_fragment in \
  'resolver 127.0.0.11 valid=10s ipv6=off;' \
  'resolver_timeout 5s;' \
  'set $filmott_active_backend backend-$filmott_active_slot:3001;' \
  'set $filmott_active_frontend frontend-$filmott_active_slot:3000;' \
  'proxy_pass http://$filmott_active_backend;' \
  'proxy_pass http://$filmott_active_frontend;'; do
  if [[ "$nginx_config" != *"$required_fragment"* ]]; then
    echo "Nginx Docker DNS 재해석 계약이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done
if [[ "$nginx_config" == *'proxy_pass http://backend;'* ]] ||
  [[ "$nginx_config" == *'proxy_pass http://frontend;'* ]]; then
  echo 'Nginx가 정적으로 해석된 active upstream을 다시 사용합니다.' >&2
  exit 1
fi

ci_workflow="$(<"${repo_root}/.github/workflows/ci.yml")"
for required_fragment in \
  'production_config="$(docker compose --profile legacy --env-file /dev/null -f docker-compose.prod.yml config --format json)"' \
  'nginx postgres' \
  'frontend-blue frontend-green backend-blue backend-green' \
  'frontend backend' \
  '.services[$service].logging.driver == "json-file"' \
  '.services[$service].logging.options["max-size"] == "20m"' \
  '.services[$service].logging.options["max-file"] == "5"' \
  '.services.certbot.logging == null' \
  'bash scripts/nginx-docker-dns.test.sh'; do
  if [[ "$ci_workflow" != *"$required_fragment"* ]]; then
    echo "CI resolved log rotation 검증이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done

for forbidden_fragment in \
  'compose restart nginx' \
  'compose up -d' \
  'docker compose down'; do
  if [[ "$deploy_workflow" == *"$forbidden_fragment"* ]]; then
    echo "Deploy workflow가 검증된 blue-green 스크립트 밖에서 lifecycle을 변경합니다: ${forbidden_fragment}" >&2
    exit 1
  fi
done

blue_green_script="$(<"${repo_root}/scripts/deploy-blue-green.sh")"
for required_fragment in \
  "trap '' PIPE" \
  'mktemp "${FILMOTT_RECOVERY_LOG_DIR:-/tmp}/filmott-blue-green-recovery.XXXXXX"' \
  'Rollback failed; preserving both slots and uncertainty marker' \
  'blue_green_compose build "frontend-${slot}" "backend-${slot}"' \
  'blue_green_compose up -d --no-deps --force-recreate' \
  'blue_green_compose exec -T nginx nginx -s reload' \
  'FILMOTT_BLUE_GREEN_DRAIN_SECONDS:-120' \
  'blue_green_start_probe' \
  'blue_green_verify_observers' \
  'blue_green_wait_drain' \
  'blue_green_finish_probe' \
  'blue_green_signal_sse_cutover' \
  'blue_green_compose rm -sf' \
  'Retired slot cleanup failed after release commit' \
  'FILMOTT_DEPLOY_MIN_FREE_MB:-10240' \
  'blue_green_require_disk_headroom "$FILMOTT_REPO_ROOT"' \
  'FILMOTT_REQUIRE_CUTOVER' \
  'Manual cutover target is stale' \
  'Manual cutover did not activate target' \
  'blue-green-smoke.sh' \
  'git -C "$FILMOTT_REPO_ROOT" reset --hard "$target_sha"'; do
  if [[ "$blue_green_script" != *"$required_fragment"* ]]; then
    echo "Blue-green 복구 안전 계약이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done

blue_green_smoke_script="$(<"${repo_root}/scripts/blue-green-smoke.sh")"
for required_fragment in \
  'blue_green_wait_probe_ready' \
  'FILMOTT_SMOKE_READY_FILE' \
  'blue_green_sse_marker_matches' \
  'openssl rand -hex 16'; do
  if [[ "$blue_green_smoke_script" != *"$required_fragment"* ]]; then
    echo "Blue-green 관측 helper 계약이 누락됐습니다: ${required_fragment}" >&2
    exit 1
  fi
done

for forbidden_fragment in \
  'compose down' \
  'docker volume' \
  '--volumes' \
  'blue_green_compose stop' \
  'compose restart nginx'; do
  if [[ "$blue_green_script" == *"$forbidden_fragment"* ]]; then
    echo "Blue-green app 배포 상태 머신에 금지된 lifecycle 범위가 있습니다: ${forbidden_fragment}" >&2
    exit 1
  fi
done

pre_recovery_output="${blue_green_script%%blue_green_error \"Deploy interrupted by \${signal}\"*}"
if [[ "$pre_recovery_output" != *"trap '' PIPE"* ]] ||
  [[ "$pre_recovery_output" != *'exec >> "$recovery_log" 2>&1'* ]]; then
  echo '중단 신호 복구가 출력 전에 SIGPIPE 보호와 서버 로그 전환을 수행하지 않습니다.' >&2
  exit 1
fi

bash "${repo_root}/scripts/blue-green-deploy.test.sh"
bash "${repo_root}/scripts/blue-green-smoke.test.sh"

echo '운영 스크립트 안전 회귀 검증 통과'
