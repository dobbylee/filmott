import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// 자격값 없이 dashboard/provisioning payload를 만든다. 네트워크 요청은 하지 않는다.
const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const uid = args.includes('--datasource') ? option('--datasource') : '';
const out = args.includes('--out') ? option('--out') : '';
if (!/^[\w-]{1,80}$/.test(uid) || !out) {
  throw new Error('사용법: node ops/monitoring/render.mjs --datasource UID --out DIRECTORY [--with-synthetic] [--enable-alerts]');
}
const specs = JSON.parse(await readFile(new URL('./alerts.json', import.meta.url), 'utf8'))
  .filter((rule) => !rule.requiresSyntheticCheck || args.includes('--with-synthetic'));
const datasource = { type: 'prometheus', uid };
const legacy = (title, type, unit, expr) => ({ title, type, unit, targets: [{ expr, legend: '{{job}} {{__name__}}' }] });
const basePanels = [
  legacy('V8 heap 사용률', 'timeseries', 'percentunit', 'filmott_node_heap_used_bytes{job="filmott-process"} / filmott_node_heap_limit_bytes{job="filmott-process"}'),
  legacy('프로세스 RSS', 'timeseries', 'bytes', 'filmott_process_resident_memory_bytes{job="filmott-process"}'),
  legacy('V8 heap 사용량과 한도', 'timeseries', 'bytes', '{__name__=~"filmott_node_heap_used_bytes|filmott_node_heap_limit_bytes",job="filmott-process"}'),
  legacy('내부 수집 상태', 'timeseries', 'short', 'up{job=~"filmott-process|filmott-release|filmott-collector"}'),
  legacy('현재 Nginx release', 'table', 'short', 'filmott_active_release_info{job="filmott-release"} and on(job,instance) (up{job="filmott-release"} == 1)'),
  legacy('remote-write 마지막 성공 후 경과', 'timeseries', 's', 'time() - prometheus_remote_storage_queue_highest_sent_timestamp_seconds{job="filmott-collector"}'),
  legacy('공개 API probe (연결 전에는 데이터 없음)', 'timeseries', 'short', 'probe_success{job="filmott-public-api"}'),
  { title: '앱 지표 sample 수 / scrape 한도', type: 'timeseries', unit: 'percentunit',
    description: '한도(sample_limit)를 1개라도 넘으면 filmott-process scrape 전체가 실패해 up=0이 되고 이 값은 100%를 넘는다. 값이 0으로 떨어지거나 끊기면 응답 실패·timeout·body 한도 초과를 의심한다. 60%를 넘기 전에 label 값을 줄이거나 예산을 다시 계산한다.',
    targets: [{ expr: 'scrape_samples_scraped{job="filmott-process"} / scrape_sample_limit{job="filmott-process"}', legend: 'filmott-process' }] },
];
// 채팅 요청은 하루 수십~수백 건이라 짧은 rate 창은 대부분 비어 있다. 추이는 1시간 창, 요약은 선택한 기간 전체를 쓴다.
// 요청이 없는 창의 histogram_quantile은 NaN이므로 `>= 0`으로 걸러 0초처럼 보이지 않게 한다.
const chat = (name, filter = '') => `${name}{job="filmott-process"${filter ? ',' + filter : ''}}`;
const quantile = (q, metric, by = '', filter = '') =>
  `histogram_quantile(${q}, sum by (le${by ? ', ' + by : ''}) (increase(${chat(metric + '_bucket', filter)}[1h]))) >= 0`;
const chatPanels = [
  { title: '채팅 단계별 소요 p50/p90 (1시간 창)', type: 'timeseries', unit: 's',
    description: '어느 단계가 느린가. reference는 참조 작품이 있을 때만, answer는 재생성을 포함한다. 요청이 없던 시간은 비어 있다.',
    targets: [
      { expr: quantile(0.5, 'filmott_chat_stage_duration_seconds', 'stage'), legend: '{{stage}} p50' },
      { expr: quantile(0.9, 'filmott_chat_stage_duration_seconds', 'stage'), legend: '{{stage}} p90' },
    ] },
  { title: '채팅 단계별 평균 소요 (선택 기간)', type: 'bargauge', unit: 's',
    description: '선택한 기간 전체의 단계별 평균. 건수가 적을 때 p90보다 안정적이다.',
    targets: [{ expr: `sum by (stage) (increase(${chat('filmott_chat_stage_duration_seconds_sum')}[$__range])) / sum by (stage) (increase(${chat('filmott_chat_stage_duration_seconds_count')}[$__range])) >= 0`, legend: '{{stage}}' }] },
  { title: '채팅 첫 글자·완료까지 p50/p90 (1시간 창)', type: 'timeseries', unit: 's',
    description: '요청 시작→사용자에게 간 첫 본문, 첫 답변 AI 호출 시작→첫 본문, 완료된 요청의 전체 시간.',
    targets: [
      { expr: quantile(0.5, 'filmott_chat_first_text_seconds'), legend: '요청→첫 글자 p50' },
      { expr: quantile(0.9, 'filmott_chat_first_text_seconds'), legend: '요청→첫 글자 p90' },
      { expr: quantile(0.9, 'filmott_chat_answer_first_text_seconds'), legend: '답변 호출→첫 글자 p90' },
      { expr: quantile(0.5, 'filmott_chat_request_duration_seconds', '', 'outcome="completed"'), legend: '완료까지 p50' },
      { expr: quantile(0.9, 'filmott_chat_request_duration_seconds', '', 'outcome="completed"'), legend: '완료까지 p90' },
    ] },
  { title: '채팅 첫 글자·완료까지 p50/p90 (선택 기간)', type: 'stat', unit: 's',
    description: '선택한 기간 전체를 하나의 분포로 본 값.',
    targets: [
      { expr: `histogram_quantile(0.5, sum by (le) (increase(${chat('filmott_chat_first_text_seconds_bucket')}[$__range]))) >= 0`, legend: '첫 글자 p50' },
      { expr: `histogram_quantile(0.9, sum by (le) (increase(${chat('filmott_chat_first_text_seconds_bucket')}[$__range]))) >= 0`, legend: '첫 글자 p90' },
      { expr: `histogram_quantile(0.5, sum by (le) (increase(${chat('filmott_chat_request_duration_seconds_bucket', 'outcome="completed"')}[$__range]))) >= 0`, legend: '완료 p50' },
      { expr: `histogram_quantile(0.9, sum by (le) (increase(${chat('filmott_chat_request_duration_seconds_bucket', 'outcome="completed"')}[$__range]))) >= 0`, legend: '완료 p90' },
    ] },
  { title: '채팅 요청 결과 건수 (1시간 창)', type: 'timeseries', unit: 'short',
    description: 'completed·failed·aborted별 최근 1시간 요청 수. backend가 모든 stage·outcome series를 프로세스 시작 때 0으로 만들어 두므로, 재시작·slot 전환 뒤의 counter reset도 increase가 첫 요청부터 센다.',
    targets: [{ expr: `sum by (outcome) (increase(${chat('filmott_chat_request_duration_seconds_count')}[1h]))`, legend: '{{outcome}}' }] },
  { title: '채팅 실패·중단 비율 (선택 기간)', type: 'stat', unit: 'percentunit',
    description: '선택한 기간의 전체 요청 중 failed·aborted 비율과 전체 건수. 건수가 적으면 비율이 크게 흔들린다.',
    targets: [
      { expr: `sum by (outcome) (increase(${chat('filmott_chat_request_duration_seconds_count', 'outcome=~"failed|aborted"')}[$__range])) / ignoring(outcome) group_left sum(increase(${chat('filmott_chat_request_duration_seconds_count')}[$__range]))`, legend: '{{outcome}}' },
    ] },
  { title: '채팅 진행 중 요청과 답변 재시도', type: 'timeseries', unit: 'short',
    description: '진행 중 요청 수(gauge)와 최근 1시간 답변 재시도 수.',
    targets: [
      { expr: `max(${chat('filmott_chat_requests_in_flight')})`, legend: '진행 중' },
      { expr: `sum(increase(${chat('filmott_chat_answer_retries_total')}[1h]))`, legend: '재시도 (1시간)' },
    ] },
  { title: '채팅 요청 건수 (선택 기간)', type: 'stat', unit: 'short',
    description: '위 비율과 분위수의 표본 수. 수십 건 미만이면 p90은 참고만 한다.',
    targets: [{ expr: `sum by (outcome) (increase(${chat('filmott_chat_request_duration_seconds_count')}[$__range]))`, legend: '{{outcome}}' }] },
];
const instantTypes = new Set(['table', 'stat', 'bargauge']);
const panel = ({ title, type, unit, targets, description }, id, gridPos) => ({
  id, title, type, datasource, gridPos, ...(description ? { description } : {}),
  fieldConfig: { defaults: { unit, custom: { spanNulls: false } }, overrides: [] },
  targets: targets.map(({ expr, legend }, t) => ({
    refId: String.fromCharCode(65 + t), expr, datasource, instant: instantTypes.has(type), range: !instantTypes.has(type),
    format: type === 'table' ? 'table' : 'time_series', legendFormat: legend,
  })),
  options: type === 'table' ? { showHeader: true }
    : type === 'stat' ? { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, textMode: 'value_and_name', colorMode: 'none', graphMode: 'none' }
      : type === 'bargauge' ? { reduceOptions: { calcs: ['lastNotNull'], fields: '', values: false }, orientation: 'horizontal', displayMode: 'basic' }
        : { legend: { displayMode: 'list', placement: 'bottom' } },
});
const grid = (i, top) => ({ x: (i % 2) * 12, y: top + Math.floor(i / 2) * 8, w: 12, h: 8 });
const chatTop = Math.ceil(basePanels.length / 2) * 8;
const dashboard = {
  uid: 'filmott-minimal', title: 'Filmott 기본 운영 관측', tags: ['filmott'], schemaVersion: 41,
  timezone: 'Asia/Seoul', refresh: '30s', time: { from: 'now-6h', to: 'now' },
  description: '메모리·내부 수집·현재 Nginx release·외부 API·채팅 응답 시간. 수집 누락을 0으로 채우지 않습니다. release와 process는 별도 scrape로 전환 순간 원자적 snapshot은 아닙니다.',
  panels: [
    ...basePanels.map((p, i) => panel(p, i + 1, grid(i, 0))),
    { id: basePanels.length + 1, type: 'row', title: '채팅 응답 시간', collapsed: false, gridPos: { x: 0, y: chatTop, w: 24, h: 1 }, panels: [] },
    ...chatPanels.map((p, i) => panel(p, basePanels.length + 2 + i, grid(i, chatTop + 1))),
  ],
};
const rules = specs.map((rule) => ({
  uid: rule.uid, title: rule.title, condition: 'B', for: rule.for,
  noDataState: 'NoData', execErrState: 'Alerting', isPaused: !args.includes('--enable-alerts'),
  labels: { service: 'filmott', severity: rule.severity },
  annotations: { summary: rule.summary },
  data: [
    { refId: 'A', queryType: '', relativeTimeRange: { from: 600, to: 0 }, datasourceUid: uid,
      model: { refId: 'A', expr: rule.expr, instant: true, range: false, datasource, intervalMs: 1000, maxDataPoints: 43200 } },
    { refId: 'B', relativeTimeRange: { from: 0, to: 0 }, datasourceUid: '__expr__',
      model: { refId: 'B', type: 'threshold', expression: 'A', datasource: { type: '__expr__', uid: '__expr__' },
        conditions: [{ evaluator: { params: [0], type: 'gt' }, operator: { type: 'and' }, query: { params: ['B'] }, reducer: { params: [], type: 'last' }, type: 'query' }] } },
  ],
}));
await mkdir(out, { recursive: true });
for (const [name, data] of Object.entries({
  'dashboard.json': dashboard,
  'grafana-alerts.json': { apiVersion: 1, groups: [{ orgId: 1, name: 'filmott-minimal', folder: 'Filmott', interval: '1m', rules }] },
  'prometheus-rules.json': { groups: [{ name: 'filmott-minimal', rules: specs.map(r => ({ alert: r.uid, expr: `(${r.expr}) > 0`, for: r.for, labels: { service: 'filmott', severity: r.severity }, annotations: { summary: r.summary } })) }] },
})) {
  await writeFile(path.join(out, name), JSON.stringify(data, null, 2) + '\n');
}
console.log(`생성 완료: ${path.resolve(out)} (alert ${rules.length}개)`);
