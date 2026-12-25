#!/usr/bin/env bash

# pg_stat_statements 누적 통계를 서버의 비공개 디렉터리에 저장한다.
# 읽기만 하며 통계를 초기화하지 않는다. 절차는 ops/monitoring/README.md를 따른다.

set -Eeuo pipefail

usage() {
  echo '사용법: export-pgss-snapshot.sh [--with-query-text]' >&2
  echo '  --with-query-text  query text도 별도 파일로 저장한다(utility 문장의 literal이 남을 수 있음)' >&2
}

with_query_text=0
for option in "$@"; do
  case "$option" in
    --with-query-text) with_query_text=1 ;;
    *)
      usage
      exit 2
      ;;
  esac
done

snapshot_dir="${PGSS_SNAPSHOT_DIR:-/home/ubuntu/pgss-snapshots}"
container="${POSTGRES_CONTAINER:-filmott-postgres-1}"
stats_user="${PGSS_USER:-filmott_stats}"
stats_db="${PGSS_DB:-postgres}"
prefix="${snapshot_dir}/pgss_$(date -u +%Y%m%dT%H%M%SZ)"

umask 077
mkdir -p "$snapshot_dir"
# 기존 디렉터리의 권한은 바꾸지 않는다. 경로를 잘못 지정했을 수 있다.
if [ -z "$(find "$snapshot_dir" -maxdepth 0 -type d -perm 700)" ]; then
  echo "snapshot 디렉터리는 권한이 700이어야 합니다: ${snapshot_dir}" >&2
  exit 1
fi

kinds=(meta stats)
if [ "$with_query_text" -eq 1 ]; then
  kinds+=(querytext)
fi

cleanup() {
  rm -f "${prefix}"_*.part
}
trap cleanup EXIT

copy_csv() {
  local kind="$1"
  local query="$2"

  if [ -e "${prefix}_${kind}.csv" ]; then
    echo "같은 시각의 snapshot이 이미 있습니다: ${prefix}_${kind}.csv" >&2
    return 1
  fi
  docker exec \
    -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=15s -c TimeZone=UTC' \
    "$container" psql -X -q -v ON_ERROR_STOP=1 -U "$stats_user" -d "$stats_db" \
    -c "COPY (${query}) TO STDOUT WITH (FORMAT csv, HEADER)" > "${prefix}_${kind}.part"
}

copy_csv meta "
  SELECT now() AS captured_at,
         current_setting('server_version_num') AS server_version_num,
         pg_postmaster_start_time() AS postmaster_start_time,
         info.dealloc,
         info.stats_reset,
         (SELECT count(*) FROM pg_stat_statements(false)) AS entry_count,
         current_setting('pg_stat_statements.max') AS max,
         current_setting('pg_stat_statements.track') AS track,
         current_setting('pg_stat_statements.track_utility') AS track_utility,
         current_setting('pg_stat_statements.track_planning') AS track_planning,
         current_setting('pg_stat_statements.save') AS save
    FROM pg_stat_statements_info AS info"
copy_csv stats 'SELECT * FROM pg_stat_statements(false)'
if [ "$with_query_text" -eq 1 ]; then
  copy_csv querytext \
    'SELECT userid, dbid, toplevel, queryid, query FROM pg_stat_statements(true)'
fi

# 모두 성공했을 때만 완성된 이름으로 바꾼다.
for kind in "${kinds[@]}"; do
  mv "${prefix}_${kind}.part" "${prefix}_${kind}.csv"
done

echo "[$(date)] pg_stat_statements snapshot 저장 완료: ${prefix}_{$(IFS=,; echo "${kinds[*]}")}.csv"
