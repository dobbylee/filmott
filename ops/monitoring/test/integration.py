#!/usr/bin/env python3
"""실제 Alloy/Prometheus/Grafana/Nginx 격리 검사. Cloud와 사용자 서버에 연결하지 않는다."""
import base64
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
ALLOY = 'grafana/alloy:v1.20.0@sha256:f111cce835516c5f99166342be7038496b52ced16667be5a11e19258a3e4cd30'
PROM = 'prom/prometheus:v3.13.3'
GRAFANA = 'grafana/grafana:12.2.0'
containers = []
network = None


def command(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.STDOUT).strip()


def request(url, auth=False):
    headers = {'Authorization': 'Basic ' + base64.b64encode(b'fixture:fixture-admin').decode()} if auth else {}
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=5) as response:
        return json.load(response)


def wait_for(label, check, timeout=60):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            last = check()
            if last:
                print(label + ': passed', flush=True)
                return last
        except (OSError, ValueError, KeyError, IndexError) as error:
            last = type(error).__name__
        time.sleep(1)
    raise AssertionError(f'{label} timeout: {last}')


with tempfile.TemporaryDirectory(prefix='filmott-monitoring-2b-') as tmp:
    root = Path(tmp)
    root.chmod(0o755)
    name = root.name.lower()
    def start(alias, image, options=None, args=None):
        cname = name + '-' + alias
        command('docker', 'create', '--name', cname, '--network', network, '--network-alias', alias,
                *(options or []), image, *(args or []))
        containers.append(cname)
        command('docker', 'start', cname)
        return cname
    def port(container, internal):
        return command('docker','port',container,str(internal)).split(':')[-1]
    def mount(source, dest):
        return ['-v', f'{source}:{dest}:ro']
    fixture_containers = []
    def write_state(**updates):
        for container, control_port in fixture_containers:
            if command('docker','inspect','--format','{{.State.Running}}',container) != 'true':
                continue
            command('docker','exec',container,'node','-e',
                    "fetch('http://127.0.0.1:"+str(control_port)+"/control',{method:'POST',body:process.argv[1]}).then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))",json.dumps(updates))
    def release(slot):
        sha = ('a' if slot == 'blue' else 'b') * 40
        (root/'runtime'/'upstreams.conf').write_text(
            f'map $host $filmott_active_slot {{ default "{slot}"; }}\n'
            f'map $host $filmott_active_sha {{ default "{sha}"; }}\n'
            f'map $host $filmott_previous_frontend {{ default "frontend-{slot}:3000"; }}\n')
    try:
        network = command('docker','network','create',name)
        for d in ['fixture','runtime','certs/live/filmott.kr','generated','dashboards','provisioning/datasources','provisioning/alerting','provisioning/dashboards','provisioning/plugins']:
            (root/d).mkdir(parents=True,exist_ok=True)
        shutil.copy(ROOT/'ops/monitoring/test/fixture.cjs',root/'fixture/server.cjs')
        release('blue')
        command('openssl','req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN=filmott.kr',
                '-keyout',str(root/'certs/live/filmott.kr/privkey.pem'),'-out',str(root/'certs/live/filmott.kr/fullchain.pem'))
        command('node',str(ROOT/'ops/monitoring/render.mjs'),'--datasource','filmott-prometheus','--out',str(root/'generated'),'--enable-alerts')
        # 원래 지속시간은 promtool로 검증하고, 전송 검사는 scrape 주기/timeout만 단축한다.
        config = Path(os.environ.get('FILMOTT_ALLOY_CONFIG_UNDER_TEST', ROOT/'ops/monitoring/config.alloy')).read_text()
        # 운영 sample_limit을 fixture에 전달해 '한도+1이면 scrape 전체 실패'를 실제 값으로 검사한다.
        process_limits = re.search(r'prometheus\.scrape "process" \{.*?sample_limit = (\d+).*?body_size_limit = "(\d+)KiB"', config, re.S)
        sample_limit = int(process_limits.group(1))
        assert 300 <= sample_limit <= 2000 and int(process_limits.group(2)) * 1024 >= sample_limit * 200
        (root/'config.alloy').write_text(config.replace('scrape_interval = "30s"','scrape_interval = "2s"').replace('scrape_timeout = "8s"','scrape_timeout = "1s"'))
        (root/'token').write_text('fixture-token\n')
        # 실제 운영 overlay의 자원/노출/secret 계약을 확인한다. 값은 출력하지 않는다.
        compose_root=root/'compose'
        (compose_root/'backend').mkdir(parents=True)
        (compose_root/'backend/.env.production').touch()
        shutil.copy(ROOT/'docker-compose.prod.yml',compose_root/'prod.yml')
        shutil.copy(Path(os.environ.get('FILMOTT_MONITORING_COMPOSE_UNDER_TEST', ROOT/'ops/monitoring/compose.yml')),compose_root/'monitoring.yml')
        env={**os.environ,'DB_NAME':'fixture','DB_USERNAME':'fixture','DB_PASSWORD':'fixture',
             'NEXT_PUBLIC_GA_ID':'fixture','NEXT_PUBLIC_SENTRY_DSN':'https://public@example.invalid/1',
             'REVALIDATE_SECRET':'fixture','FILMOTT_GRAFANA_METRICS_TOKEN_FILE':str(root/'token')}
        cfg=json.loads(subprocess.check_output(['docker','compose','--env-file','/dev/null','-f',str(compose_root/'prod.yml'),
            '-f',str(compose_root/'monitoring.yml'),'--profile','monitoring','config','--format','json'],env=env,text=True))
        collector=cfg['services']['alloy']
        assert collector['image']==ALLOY and collector['user']=='473:473'
        assert int(collector['mem_limit'])==768*1024*1024 and float(collector['cpus'])==0.5
        assert not collector.get('ports') and not collector.get('privileged') and collector.get('network_mode')!='host'
        assert collector['read_only'] and collector['cap_drop']==['ALL'] and collector['pids_limit']==128
        assert len(collector['volumes'])==1 and collector['volumes'][0]['target']=='/etc/alloy/config.alloy'
        assert collector['volumes'][0]['read_only']
        assert collector['memswap_limit']==collector['mem_limit']
        assert collector['security_opt']==['no-new-privileges:true']
        assert collector['tmpfs']==['/var/lib/alloy:size=256m,uid=473,gid=473,mode=0700','/tmp:size=16m,uid=473,gid=473,mode=0700']
        assert len(collector['secrets'])==1 and collector['secrets'][0]['source']=='grafana_metrics_token'
        assert collector['secrets'][0]['target'].removeprefix('/run/secrets/')=='grafana_metrics_token'
        assert collector['command']==['run','--disable-reporting','--server.http.listen-addr=127.0.0.1:12345','--storage.path=/var/lib/alloy','/etc/alloy/config.alloy']
        assert all(not cfg['services'][key].get('ports') for key in ['backend-blue','backend-green'])
        assert all(str(p['target'])!='9080' for p in cfg['services']['nginx'].get('ports',[]))
        print('운영Composeoverlay접근경계: passed',flush=True)
        (root/'prometheus.json').write_text(json.dumps({'global':{'evaluation_interval':'1s'},'scrape_configs':[]}))
        prom = start('prometheus',PROM,mount(root/'prometheus.json','/etc/prometheus/prometheus.yml')+['-p','127.0.0.1::9090'],
                     ['--config.file=/etc/prometheus/prometheus.yml','--web.enable-remote-write-receiver'])
        prom_url = 'http://127.0.0.1:'+port(prom,9090)
        def query(expr):
            data = request(prom_url+'/api/v1/query?'+urllib.parse.urlencode({'query':expr}))
            assert data['status'] == 'success'
            return data['data']['result']
        blue = start('backend-blue','node:24-alpine',mount(root/'fixture','/fixture')+['-e','FIXTURE_ROLE=blue','-e',f'FIXTURE_SAMPLE_LIMIT={sample_limit}'],['node','/fixture/server.cjs'])
        green = start('backend-green','node:24-alpine',mount(root/'fixture','/fixture')+['-e','FIXTURE_ROLE=green','-e',f'FIXTURE_SAMPLE_LIMIT={sample_limit}'],['node','/fixture/server.cjs'])
        gateway = start('gateway','node:24-alpine',mount(root/'fixture','/fixture')+['-e','FIXTURE_ROLE=gateway','-p','127.0.0.1::8080'],['node','/fixture/server.cjs'])
        fixture_containers.extend([(blue,3001),(green,3001),(gateway,8080)])
        nginx = start('nginx',cfg['services']['nginx']['image'],mount(ROOT/'nginx/nginx.conf','/etc/nginx/conf.d/default.conf')+
                      mount(ROOT/'nginx/security-headers.conf','/etc/nginx/security-headers.conf')+mount(root/'runtime','/etc/nginx/runtime')+mount(root/'certs','/etc/letsencrypt'))
        command('docker','exec',nginx,'nginx','-t')
        alloy = start('alloy',ALLOY,
            mount(root/'config.alloy','/etc/alloy/config.alloy')+mount(root/'token','/run/secrets/grafana_metrics_token')+
            ['--user',collector['user'],'--read-only','--cap-drop','ALL','--security-opt',collector['security_opt'][0],
             '--memory',str(collector['mem_limit']),'--memory-swap',str(collector['memswap_limit']),'--cpus',str(collector['cpus']),'--pids-limit',str(collector['pids_limit']),
             '--tmpfs',collector['tmpfs'][0],'--tmpfs',collector['tmpfs'][1],
             '-e','GRAFANA_METRICS_URL=http://gateway:8080/api/v1/write','-e','GRAFANA_METRICS_USERNAME=fixture'],
            collector['command'])
        wait_for('실제Alloy→Nginx→remote-write→Prometheus',lambda: query('filmott_node_heap_used_bytes{job="filmott-process"}')[0]['value'][1]=='40')
        # 같은 slot에서 재시작한 상황. 재시작 query는 1분 늦게 보이므로 먼저 만들어 두고 뒤에서 확인한다.
        first_start=query('filmott_process_start_time_seconds')[0]['value'][1]
        write_state(restart=True)
        wait_for('재시작 뒤 새 시작 시각',lambda: query('filmott_process_start_time_seconds')[0]['value'][1]!=first_start)
        # histogram과 허용 label은 통과하고, 접두사 밖·허용하지 않은 label 값·release 위조는 걸러진다.
        wait_for('histogram le/stage 통과',lambda: len(query('filmott_chat_stage_duration_seconds_bucket{job="filmott-process"}'))==80)
        stage=query('filmott_chat_stage_duration_seconds_bucket{job="filmott-process"}')
        assert {s['metric']['stage'] for s in stage}=={'context','intent','reference','search','answer'}
        # Prometheus 3 scrape parser는 classic histogram의 le를 float 표기(1 → 1.0)로 정규화한다.
        assert {s['metric']['le'] for s in stage}=={'0.05','0.1','0.25','0.5','1.0','2.0','3.0','4.0','5.0','6.0','8.0','10.0','15.0','30.0','60.0','+Inf'}
        assert len(query('histogram_quantile(0.5, sum by (le, stage) (filmott_chat_stage_duration_seconds_bucket))'))==5
        for name in ['filmott_chat_first_text_seconds','filmott_chat_answer_first_text_seconds']:
            assert len(query(name+'_bucket'))==16 and len(query(name+'_count'))==1 and len(query(name+'_sum'))==1
        assert {s['metric']['outcome'] for s in query('filmott_chat_request_duration_seconds_count')}=={'completed','failed','aborted'}
        assert query('filmott_chat_requests_in_flight')[0]['value'][1]=='1' and query('filmott_chat_answer_retries_total')[0]['value'][1]=='2'
        # dashboard의 채팅 panel query가 실제 Prometheus에서 해석되고, 요청이 쌓이면 값을 낸다.
        panels=json.loads((root/'generated/dashboard.json').read_text())['panels']
        workload_row=next(i for i,p in enumerate(panels) if p['title']=='cache·background·응답 결과·재시작·TMDB 호출')
        chat_exprs=[(p['title'],t['expr'].replace('$__range','5m')) for p in panels[:workload_row]
                    for t in p.get('targets',[]) if 'filmott_chat_' in t['expr']]
        assert len(chat_exprs)==18
        usage=[t['expr'] for p in panels for t in p.get('targets',[]) if 'scrape_sample_limit' in t['expr']]
        assert len(usage)==1
        wait_for('dashboard 한도 대비 사용량',lambda: 0<float(query(usage[0])[0]['value'][1])<0.5)
        for title,expr in chat_exprs:
            wait_for('dashboard query '+title,lambda: len(query(expr))>0,30)
        stage_p90=query(chat_exprs[1][1])
        assert {s['metric']['stage'] for s in stage_p90}=={'context','intent','reference','search','answer'} and all(0<float(s['value'][1])<=60 for s in stage_p90)
        # fixture는 backend 계약처럼 label series를 첫 scrape부터 0으로 낸다(처음 값이 0이 아니면 increase가 그만큼 빠뜨린다).
        assert all(s['value'][1]=='0' for s in query('min_over_time(filmott_chat_request_duration_seconds_count[10m])')), '채팅 count가 0에서 시작하지 않음'
        # fixture의 label series가 backend 소스의 고정 목록과 같아야 아래 panel 검사가 실제 지표에 대한 검사가 된다.
        cache_source=(ROOT/'backend/src/monitoring/cache-metrics.ts').read_text()
        caches=set(re.findall(r"'(\w+)'",re.search(r'CACHE_NAMES = \[(.*?)\]',cache_source,re.S).group(1)))
        task_source=(ROOT/'backend/src/monitoring/background-task-metrics.ts').read_text()
        runs={(task,outcome) for task,outcomes in re.findall(r'(\w+): \[(.*?)\]',re.search(r'BACKGROUND_TASK_OUTCOMES = \{(.*?)\} as const',task_source,re.S).group(1),re.S)
              for outcome in re.findall(r"'(\w+)'",outcomes)}
        http_source=(ROOT/'backend/src/monitoring/http-response-metrics.ts').read_text()
        responses=set(re.findall(r"'(\w+)'",re.search(r'HTTP_RESPONSE_OUTCOMES = \[(.*?)\]',http_source,re.S).group(1)))
        tmdb_source=(ROOT/'backend/src/integrations/tmdb/tmdb-request.ts').read_text()
        tmdb_kinds,tmdb_outcomes=[set(re.findall(r"'(\w+)'",re.search(name+r' = \[(.*?)\]',tmdb_source,re.S).group(1))) for name in ['TMDB_REQUEST_KINDS','TMDB_REQUEST_OUTCOMES']]
        chat_source=(ROOT/'backend/src/chat/chat-metrics.ts').read_text()
        drain_bounds={float(v) for v in re.search(r'DISCONNECT_DRAIN_BUCKETS = \[(.*?)\]',chat_source,re.S).group(1).split(',') if v.strip()}|{float('inf')}
        def labels(expr,*names):
            found=[tuple(s['metric'].get(n) for n in names) for s in query(expr)]
            assert len(found)==len(set(found)), found
            return {f[0] for f in found} if len(names)==1 else set(found)
        tasks={task for task,_ in runs}
        assert caches and tasks and responses and labels('filmott_cache_entries','cache')==caches
        assert labels('filmott_background_tasks_running','task')==tasks and labels('filmott_background_task_runs_total','task','outcome')==runs
        assert labels('filmott_http_responses_total','outcome')==responses
        assert tmdb_kinds and tmdb_outcomes and labels('filmott_tmdb_requests_total','task','outcome')=={(k,o) for k in tmdb_kinds for o in tmdb_outcomes}
        assert {float(le) for le in labels('filmott_chat_disconnect_drain_seconds_bucket','le')}==drain_bounds
        # README "예상 규모"의 요청 전 sample 수가 fixture가 흉내 내는 backend series 수와 같다.
        readme=(ROOT/'ops/monitoring/README.md').read_text()
        expected_samples=int(re.search(r'작성 시점 backend 기준 (\d+)\(',readme).group(1))
        assert len(query('{__name__=~"filmott_.+",__name__!~"filmott_fixture_.+",job="filmott-process"}'))==expected_samples
        for counter in ['filmott_background_task_runs_total','filmott_http_responses_total','filmott_tmdb_requests_total','filmott_chat_disconnect_drain_seconds_count']:
            assert all(s['value'][1]=='0' for s in query(f'min_over_time({counter}[10m])')), counter+'가 0에서 시작하지 않음'
        # 새 행의 모든 panel query가 고정 목록의 series를 빠짐없이, 겹치지 않게 낸다.
        workload={(p['title'],t['refId']):t['expr'].replace('$__range','5m') for p in panels[workload_row+1:] for t in p['targets']}
        unbounded={'throttler','content_missing_detail'}
        failed={(task,outcome) for task,outcome in runs if outcome=='failed'}
        outcomes={outcome for _,outcome in runs}
        expected_labels={
            ('크기 상한이 없는 cache 엔트리 수','A'):(('cache',),unbounded),
            ('그 밖의 cache 엔트리 수와 person cache byte','A'):(('cache',),caches-unbounded),
            ('그 밖의 cache 엔트리 수와 person cache byte','B'):(('cache',),{'person_detail','person_credits'}),
            ('background 실행 중인 작업','A'):(('task',),tasks),
            ('background 실패와 정상 실행 수 (1시간 창)','A'):(('task','outcome'),failed),
            ('background 실패와 정상 실행 수 (1시간 창)','B'):(('outcome',),outcomes-{'failed'}),
            ('background 종료 상태별 실행 수 (선택 기간)','A'):(('outcome',),outcomes),
            **{('연결이 끊긴 채팅 요청',ref):(('job',),{None}) for ref in 'ABD'},
            ('연결이 끊긴 채팅 요청','C'):(('job',),{'filmott-process'}),
            ('backend 응답 결과 건수 (10분 창)','A'):(('outcome',),responses),
            ('backend 5xx·aborted 비율 (10분 창)','A'):(('outcome',),{'5xx','aborted'}),
            ('backend 재시작과 떠 있는 시간','A'):(('job',),{'filmott-process'}),
            ('backend 재시작과 떠 있는 시간','B'):(('job',),{'filmott-process'}),
            ('TMDB 하루 호출 수 (최근 24시간)','A'):(('job',),{None}),
            ('TMDB 하루 호출 수 (최근 24시간)','B'):(('task',),tmdb_kinds),
            ('TMDB 호출 결과 (1시간 창)','A'):(('outcome',),tmdb_outcomes),
        }
        assert workload.keys()==expected_labels.keys(), workload.keys()^expected_labels.keys()
        restart_expr=workload[('backend 재시작과 떠 있는 시간','B')]
        assert restart_expr in re.sub(r'\s+',' ',readme), '재시작 query가 README와 다름'
        for (title,ref),(names,expected) in expected_labels.items():
            wait_for(f'dashboard query {title} {ref}',lambda: labels(workload[(title,ref)],*names)==expected,90)
        ratio={s['metric']['outcome']:float(s['value'][1]) for s in query(workload[('backend 5xx·aborted 비율 (10분 창)','A')])}
        assert abs(ratio['5xx']-0.08)<1e-6 and abs(ratio['aborted']-0.04)<1e-6, ratio
        assert all(0<float(query(workload[('연결이 끊긴 채팅 요청',ref)])[0]['value'][1])<=60 for ref in 'AB')
        uptime=float(query(workload[('backend 재시작과 떠 있는 시간','A')])[0]['value'][1])
        assert 2900<uptime<3600, uptime
        status=query('filmott_fixture_status_total')
        assert len(status)==1 and status[0]['metric']['cache']=='tmdb' and status[0]['metric']['outcome']=='completed'
        wait_for('task label 여유분 수집',lambda: len(query('filmott_fixture_load{task=~"task_[0-9]{4}"}'))==200)
        wait_for('release 수집',lambda: len(query('filmott_active_release_info'))==1)
        data = query('{service="filmott"}')
        assert all(set(s['metric']) <= {'__name__','job','instance','slot','sha','le','stage','outcome','cache','task','service','environment'} for s in data)
        assert 'fixture-private' not in json.dumps(data) and 'fixture-spoof' not in json.dumps(data)
        assert not query('private_metric') and not query('filmott_fixture_bad_value_total') and not query('filmott_fixture_bad_le_bucket')
        assert [s['metric']['job'] for s in query('filmott_active_release_info')]==['filmott-release']
        assert len(query('filmott_fixture_long_le_bucket'))==3, query('filmott_fixture_long_le_bucket')
        # 앱 지표의 slot·sha는 지워지고, release scrape의 slot·sha는 그대로 남는다.
        slot_candidate=query('filmott_fixture_slot_total')
        assert len(slot_candidate)==1 and not {'slot','sha'} & set(slot_candidate[0]['metric']), slot_candidate
        assert all(not {'slot','sha'} & set(s['metric']) for s in data if s['metric']['job']=='filmott-process')
        release_info=query('filmott_active_release_info')[0]['metric']
        assert release_info['slot']=='blue' and release_info['sha']=='a'*40
        assert all(s['metric']['__name__'].startswith('filmott_') or s['metric']['__name__'] in {'up','scrape_samples_scraped','scrape_sample_limit'}
                   for s in data if s['metric']['job']=='filmott-process')
        # 한도 대비 사용량: scrape_sample_limit은 설정값, scrape_samples_scraped는 실제 응답 sample 수다.
        wait_for('scrape 사용량 지표',lambda: query('scrape_sample_limit{job="filmott-process"}')[0]['value'][1]==str(sample_limit)
                 and float(query('scrape_samples_scraped{job="filmott-process"}')[0]['value'][1])>200)
        assert not query('scrape_samples_scraped{job!="filmott-process"}') and not query('scrape_sample_limit{job!="filmott-process"}')
        assert all(s['metric']['__name__'] in {'up','prometheus_remote_storage_samples_pending','prometheus_remote_storage_samples_failed_total','prometheus_remote_storage_queue_highest_sent_timestamp_seconds'}
                   for s in data if s['metric']['job']=='filmott-collector')
        # 허용하지 않은 label(user_id)만 다른 두 series는 label이 지워진 뒤 같은 series가 되고,
        # 같은 시각의 첫 값(1)만 남는다. 둘째 값(2)은 대개 오류 없이 사라지지만, 두 값이 다른 remote-write 묶음(200개)으로
        # 갈리면 수신 쪽이 400으로 거부해 실패 counter가 오른다. 그래서 충돌이 없는 동안 실패 0을 먼저 확인하고 잠깐만 켠다.
        wait_for('label 충돌 전 remote-write 실패 없음',lambda: query('prometheus_remote_storage_samples_failed_total')[0]['value'][1]=='0')
        write_state(collision=True)
        collision=wait_for('label 충돌 수집',lambda: query('filmott_fixture_collision_total'))
        write_state(collision=False)
        assert len(collision)==1 and 'user_id' not in collision[0]['metric'] and collision[0]['value'][1]=='1', collision
        assert 'fixture-private' not in json.dumps(collision)
        wait_for('collector상태수집',lambda: query('up{job="filmott-collector"}')[0]['value'][1]=='1')
        settings = json.loads(command('docker','inspect',alloy))[0]['HostConfig']
        assert settings['Memory']==768*1024*1024 and settings['NanoCpus']==500000000
        assert 'size=256m' in settings['Tmpfs']['/var/lib/alloy']
        print('metric/label허용목록·resource hard limits: passed',flush=True)
        release('green')
        # macOS의 Docker 파일 공유는 바뀐 파일을 잠시 이전 크기로 잘라 보여 줄 수 있다. 온전히 보인 뒤 reload한다.
        wait_for('전환 파일 전달',lambda: command('docker','exec',nginx,'cat','/etc/nginx/runtime/upstreams.conf')==(root/'runtime'/'upstreams.conf').read_text().strip())
        command('docker','exec',nginx,'nginx','-s','reload')
        wait_for('green전환데이터',lambda: query('filmott_node_heap_used_bytes{job="filmott-process"}')[0]['value'][1]=='60')
        wait_for('현재release만표시',lambda: len(query('filmott_active_release_info'))==1 and query('filmott_active_release_info')[0]['metric']['slot']=='green')
        # 왼쪽 항은 앞에서 만든 재시작 때문에 아직 값을 내고, 구간 안에 release가 둘이면 unless가 그 표시를 지운다.
        assert query(restart_expr.split(' unless ')[0]) and not query(restart_expr)
        command('docker','stop',blue)
        time.sleep(5)
        wait_for('inactive종료오탐없음',lambda: len(query('up{job=~"filmott-process|filmott-release"}'))==2 and all(x['value'][1]=='1' for x in query('up{job=~"filmott-process|filmott-release"}')))
        write_state(remoteFail=True)
        time.sleep(7)
        old = query('timestamp(filmott_node_heap_used_bytes)')[0]['value'][1]
        time.sleep(5)
        assert query('timestamp(filmott_node_heap_used_bytes)')[0]['value'][1]==old
        write_state(remoteFail=False)
        wait_for('remote-write실패후복구',lambda: float(query('timestamp(filmott_node_heap_used_bytes)')[0]['value'][1])>float(old))
        # sample_limit과 같은 크기의 응답은 Nginx 9080과 body_size_limit을 지나 모두 도착한다.
        exposed=[l for l in command('docker','exec',green,'wget','-qO-','http://127.0.0.1:3001/api/internal/metrics').splitlines() if l and not l.startswith('#')]
        assert len(exposed) < sample_limit / 2
        write_state(atLimit=True)
        wait_for('sample_limit 크기 응답 전달',lambda: len(query('filmott_fixture_load'))==sample_limit-(len(exposed)-200) and query('up{job="filmott-process"}')[0]['value'][1]=='1')
        write_state(atLimit=False)
        # sample_limit을 1개라도 넘으면 부분 수집 없이 scrape 전체가 실패하고, 줄어들면 복구된다.
        write_state(oversize=True)
        wait_for('sample_limit 초과 시 scrape 실패',lambda: query('up{job="filmott-process"}')[0]['value'][1]=='0')
        # 실패한 scrape도 실제 sample 수를 보고하므로 한도 초과를 up=0과 함께 이 값으로 진단한다.
        # (Alloy v1.20 warn 로그에는 sample limit 초과 메시지가 남지 않는다.)
        wait_for('한도 초과 sample 수 보고',lambda: query('scrape_samples_scraped{job="filmott-process"}')[0]['value'][1]==str(sample_limit+1))
        write_state(oversize=False)
        wait_for('sample_limit 이하로 복구',lambda: query('up{job="filmott-process"}')[0]['value'][1]=='1')
        write_state(scrapeFail=True)
        wait_for('scrape실패up0',lambda: query('up{job="filmott-process"}')[0]['value'][1]=='0')
        write_state(scrapeFail=False)
        wait_for('scrape복구up1',lambda: query('up{job="filmott-process"}')[0]['value'][1]=='1')
        wait_for('RSS재수집',lambda: query('filmott_process_resident_memory_bytes')[0]['value'][1]=='150')
        ds = {'apiVersion':1,'datasources':[{'name':'Filmott fixture','type':'prometheus','uid':'filmott-prometheus','url':'http://prometheus:9090','access':'proxy','isDefault':True}]}
        (root/'provisioning/datasources/datasource.yaml').write_text(json.dumps(ds))
        # 알림 전송/복구 검증만 critical의 for를0초, 평가주기를10초로 단축한다.
        alert_config=json.loads((root/'generated/grafana-alerts.json').read_text())
        alert_config['groups'][0]['interval']='10s'
        for rule in alert_config['groups'][0]['rules']:
            if rule['uid']=='filmott-heap-critical': rule['for']='0s'
        alert_config['contactPoints']=[{'orgId':1,'name':'fixture','receivers':[{'uid':'fixture-receiver','type':'webhook','settings':{'url':'http://gateway:8080/notifications'},'disableResolveMessage':False}]}]
        alert_config['policies']=[{'orgId':1,'receiver':'fixture','group_by':['alertname'],'group_wait':'0s','group_interval':'1s','repeat_interval':'1h'}]
        (root/'provisioning/alerting/alerts.json').write_text(json.dumps(alert_config))
        shutil.copy(root/'generated/dashboard.json',root/'dashboards/dashboard.json')
        (root/'provisioning/dashboards/dashboard.yaml').write_text(json.dumps({'apiVersion':1,'providers':[{'name':'filmott','folder':'Filmott','type':'file','options':{'path':'/var/lib/fixture-dashboards'}}]}))
        grafana=start('grafana',GRAFANA,mount(root/'provisioning','/etc/grafana/provisioning')+mount(root/'dashboards','/var/lib/fixture-dashboards')+
                      ['-p','127.0.0.1::3000','-e','GF_SECURITY_ADMIN_USER=fixture','-e','GF_SECURITY_ADMIN_PASSWORD=fixture-admin','-e','GF_ANALYTICS_REPORTING_ENABLED=false','-e','GF_ANALYTICS_CHECK_FOR_UPDATES=false','-e','GF_PLUGINS_PREINSTALL_DISABLED=true'])
        grafana_url='http://127.0.0.1:'+port(grafana,3000)
        wait_for('Grafana실제dashboard로딩',lambda: request(grafana_url+'/api/dashboards/uid/filmott-minimal',True)['dashboard']['uid']=='filmott-minimal')
        rules=wait_for('Grafana실제alertprovisioning',lambda: request(grafana_url+'/api/v1/provisioning/alert-rules',True))
        assert len(rules)==4
        assert {r['uid'] for r in rules}=={'filmott-heap-warning','filmott-heap-critical','filmott-scrape-failed','filmott-telemetry-missing'}
        notifications_url='http://127.0.0.1:'+port(gateway,8080)+'/notifications'
        write_state(heapHigh=True)
        def notified(status):
            return any(alert.get('labels',{}).get('alertname')=='Filmott heap 90% 이상' and alert.get('status')==status
                       for item in request(notifications_url) for alert in item.get('alerts',[]))
        wait_for('Grafana경고localwebhook수신',lambda:notified('firing'),90)
        write_state(heapHigh=False)
        wait_for('Grafana복구localwebhook수신',lambda:notified('resolved'),90)
        command('docker','stop',alloy)
        assert command('docker','exec',nginx,'wget','-qO-','http://backend-green:3001/api/')=='Hello World!'
        print('collector중단후앱응답·Grafanaartifact해석: passed',flush=True)
        print(json.dumps({'status':'passed','series':len(data),'grafanaRules':len(rules),'note':'Cloud/사용자 알림수신은 미검증; local webhook 검증, transport실습scrape2s, production30s'}),flush=True)
    finally:
        for container in reversed(containers):
            if os.environ.get('FILMOTT_TEST_KEEP_LOGS'):
                try: Path(os.environ['FILMOTT_TEST_KEEP_LOGS'],container+'.log').write_text(command('docker','logs',container))
                except subprocess.CalledProcessError: pass
            subprocess.run(['docker','rm','-f','-v',container],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=False)
        if network:
            subprocess.run(['docker','network','rm',network],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=False)
