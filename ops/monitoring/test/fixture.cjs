const http = require('node:http');
const role = process.env.FIXTURE_ROLE;
const notifications = [];
let state = { scrapeFail: false, remoteFail: false, heapHigh: false, atLimit: false, oversize: false, collision: false };
// 실제 backend와 같은 지표·label series에 여유분 200을 더하고,
// 걸러져야 하는 후보(접두사 밖, 허용하지 않은 label·값, release 위조, label 충돌)를 함께 섞는다.
const SAMPLE_LIMIT = Number(process.env.FIXTURE_SAMPLE_LIMIT || 0);
const buckets = ['0.05', '0.1', '0.25', '0.5', '1', '2', '3', '4', '5', '6', '8', '10', '15', '30', '60', '+Inf'];
// backend 계약처럼 모든 label series가 첫 scrape부터 0으로 존재하고, 이후 scrape마다 요청이 늘어난 것처럼 커진다.
// 처음 나타난 series의 첫 값은 increase가 세지 않으므로 0에서 시작해야 dashboard 건수가 맞는다.
let scrapes = -1;
// slot마다 시작 시각이 다르다. restart는 같은 slot에서 시작 시각이 바뀌고 counter가 0으로 돌아가는 상황이다.
let startedAt = Math.floor(Date.now() / 1000) - (role === 'green' ? 1800 : 3600);
// 아래 label 값은 backend 소스와 같아야 한다. integration 검사가 backend 소스와 비교한다.
const drainBuckets = ['0.1', '0.5', '1', '2', '5', '10', '30', '60', '+Inf'];
const caches = ['person_detail', 'person_credits', 'content_missing_detail', 'content_removed_detail', 'adult_blocked_ids', 'related_content', 'related_content_in_flight', 'anonymous_chat_ip', 'throttler'];
const tasks = {
  recommendation_metadata: ['succeeded', 'failed'],
  ranking_metadata: ['succeeded', 'failed'],
  content_detail_refresh: ['succeeded', 'failed', 'skipped'],
  ranking_korean_tv: ['succeeded', 'failed'],
  streaming_highlights: ['succeeded', 'failed', 'skipped'],
  person_cache_cleanup: ['succeeded', 'failed'],
  refresh_token_cleanup: ['succeeded', 'failed'],
};
// scrape마다 늘어나는 응답 수. 합이 25라 5xx·aborted 비율은 각각 0.08, 0.04다.
const responses = { '2xx': 16, '3xx': 3, '4xx': 3, '5xx': 2, aborted: 1 };
const tmdbKinds = ['content_detail', 'person', 'search', 'discover', 'other'];
const tmdbOutcomes = ['succeeded', 'not_found', 'rate_limited', 'failed'];
function workload() {
  const busy = scrapes > 0 ? 1 : 0;
  return [
    ...caches.map((cache, i) => `filmott_cache_entries{cache="${cache}"} ${(i + 1) * scrapes}`),
    ...['person_detail', 'person_credits'].map((cache, i) => `filmott_cache_bytes{cache="${cache}"} ${(i + 1) * 1000 * scrapes}`),
    ...Object.entries(tasks).flatMap(([task, outcomes]) => [
      `filmott_background_tasks_running{task="${task}"} ${busy}`,
      ...outcomes.map(outcome => `filmott_background_task_runs_total{task="${task}",outcome="${outcome}"} ${scrapes}`),
    ]),
    `filmott_chat_disconnected_requests_in_flight ${busy}`,
    ...histogram('filmott_chat_disconnect_drain_seconds', '', [''], drainBuckets),
    `filmott_process_start_time_seconds ${startedAt}`,
    ...Object.entries(responses).map(([outcome, count]) => `filmott_http_responses_total{outcome="${outcome}"} ${count * scrapes}`),
    ...tmdbKinds.flatMap(kind => tmdbOutcomes.map(outcome => `filmott_tmdb_requests_total{task="${kind}",outcome="${outcome}"} ${scrapes}`)),
  ];
}
function histogram(name, label, values, bounds = buckets) {
  const lines = [`# HELP ${name} fixture histogram`, `# TYPE ${name} histogram`];
  for (const value of values) {
    const extra = label ? `${label}="${value}",` : '';
    bounds.forEach((le, i) => lines.push(`${name}_bucket{${extra}le="${le}"} ${(i + 1) * scrapes}`));
    const own = label ? `{${label}="${value}"}` : '';
    lines.push(`${name}_sum${own} ${12.5 * scrapes}`, `${name}_count${own} ${bounds.length * scrapes}`);
  }
  return lines;
}
function metricsBody(heap) {
  scrapes += 1;
  const lines = [
    `filmott_node_heap_used_bytes ${heap}`, 'filmott_node_heap_limit_bytes 100', 'filmott_process_resident_memory_bytes 150',
    'private_metric{user_id="fixture-private"} 1',
    'filmott_fixture_bad_value_total{stage="fixture-private@example.com"} 1',
    'filmott_fixture_bad_le_bucket{le="010-1234-5678"} 1',
    // 계산으로 만든 긴 소수 경계는 그대로 통과해야 한다(일부 bucket만 빠지면 분위수가 틀린다).
    'filmott_fixture_long_le_bucket{le="0.30000000000000004"} 1',
    'filmott_fixture_long_le_bucket{le="1.2345678901234567e+08"} 2',
    'filmott_fixture_long_le_bucket{le="+Inf"} 3',
    'filmott_fixture_slot_total{slot="fixture-private-slot",sha="fixture-private-sha"} 1',
    'filmott_active_release_info{slot="fixture-spoof",sha="fixture-private"} 1',
    ...(state.collision ? ['filmott_fixture_collision_total{user_id="fixture-private-a"} 1', 'filmott_fixture_collision_total{user_id="fixture-private-b"} 2'] : []),
    'filmott_fixture_status_total{cache="tmdb",outcome="completed"} 3',
    ...histogram('filmott_chat_stage_duration_seconds', 'stage', ['context', 'intent', 'reference', 'search', 'answer']),
    ...histogram('filmott_chat_first_text_seconds', '', ['']),
    ...histogram('filmott_chat_answer_first_text_seconds', '', ['']),
    ...histogram('filmott_chat_request_duration_seconds', 'outcome', ['completed', 'failed', 'aborted']),
    'filmott_chat_requests_in_flight 1', 'filmott_chat_answer_retries_total 2',
    'filmott_chat_answer_first_output_timeouts_total 1',
    ...workload(),
  ];
  // 평소에는 이후 지표가 늘어날 여유분을 둔다. atLimit은 sample_limit과 같게, oversize는 1개 넘긴다.
  const samples = lines.filter(line => !line.startsWith('#')).length;
  const padding = state.oversize ? SAMPLE_LIMIT + 1 - samples : state.atLimit ? SAMPLE_LIMIT - samples : 200;
  for (let i = 0; i < padding; i++) lines.push(`filmott_fixture_load{task="task_${String(i).padStart(4, '0')}"} ${i}`);
  return lines.join('\n') + '\n';
}
http.createServer((req, res) => {
  if (req.url === '/control' && req.method === 'POST') {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const next = JSON.parse(Buffer.concat(chunks).toString());
      if (!Object.entries(next).every(([key,value]) => ['scrapeFail','remoteFail','heapHigh','atLimit','oversize','collision','restart'].includes(key) && typeof value === 'boolean')) {
        res.writeHead(400).end(); return;
      }
      const { restart, ...flags } = next;
      if (restart) { scrapes = -1; startedAt += 600; }
      state = { ...state, ...flags };
      res.end('ok');
    });
    return;
  }
  if (role === 'gateway') {
    if (req.url === '/notifications' && req.method === 'POST') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        notifications.push(JSON.parse(Buffer.concat(chunks).toString()));
        res.writeHead(200).end('ok');
      });
      return;
    }
    if (req.url === '/notifications' && req.method === 'GET') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(notifications));
      return;
    }
    if (req.url !== '/api/v1/write') { res.writeHead(404).end(); return; }
    if (req.headers.authorization !== 'Basic ' + Buffer.from('fixture:fixture-token').toString('base64')) {
      res.writeHead(401).end(); return;
    }
    if (state.remoteFail) { res.writeHead(503).end('fixture unavailable'); return; }
    const upstream = http.request('http://prometheus:9090/api/v1/write', { method:'POST',headers:req.headers }, response => {
      res.writeHead(response.statusCode); response.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502).end(); });
    req.pipe(upstream);
    return;
  }
  if (req.url === '/api/') { res.end('Hello World!'); return; }
  if (req.url !== '/api/internal/metrics') { res.writeHead(404).end(); return; }
  if (state.scrapeFail) { res.writeHead(503).end(); return; }
  const heap = state.heapHigh ? 95 : role === 'green' ? 60 : 40;
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.end(metricsBody(heap));
}).listen(role === 'gateway' ? 8080 : 3001, '0.0.0.0');
