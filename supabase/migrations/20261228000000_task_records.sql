-- B03 작업 기록과 동기화 범위. 규격은 docs/connector-contract.md다.
--
-- 서버에 남는 업무 내용은 step_inputs.instruction(지시문), 상태, result_summaries(개수와 참·거짓)뿐이다. 자유롭게 쓸 수
-- 있는 글 열은 instruction 하나이고, 나머지 글 열은 정한 낱말이나 빗금·공백·마침표를 못 쓰는 참조만 받는다.
-- 코드, 경로, 변경분, 대화, 로그, 실제 세션 ID를 담을 열은 만들지 않는다.
--
-- 새 테이블은 API에서 직접 읽거나 쓸 수 없고 아래 함수로만 다룬다. 작업의 상태를 바꾸거나 지우는 함수는 모두 먼저
-- 사용자 잠금(private.lock_user)을 얻고, 그 뒤에 권한을 확인한다.

create extension if not exists pgmq;

-- 형식이 틀린 요청의 DB 오류에는 받은 글이 실린다(깨진 JSON, UUID가 아닌 값, check 오류의 행 전체). 함수 안에서는 붙잡지만
-- 함수에 닿기 전의 오류와 다른 테이블의 오류는 막을 수 없으므로, API 연결의 오류를 서버 로그에 적지 않는다. 오류는 요청한 쪽에
-- 그대로 응답된다.
alter role authenticator set log_min_messages = 'log';
-- Supabase는 10초 넘게 걸린 문장의 실행 계획을 로그에 적는다. 요청 본문이 매개변수로 함께 실리지 않게 한다.
alter role authenticator set auto_explain.log_parameter_max_length = 0;

-- 비밀값과 값의 형식 --------------------------------------------------------

-- 흔한 비밀값 형식이 들어 있는지 답한다. packages/contract/src/secrets.ts와 같은 형식을 본다. 한쪽을 고치면 함께 고친다.
-- shortcut: 정규식이라 형식이 알려지지 않은 비밀값과 문장 속 비밀번호는 잡지 못한다. 새는 형식이 확인되면 더한다.
create function private.has_secret(p_text text) returns boolean
language sql immutable set search_path = '' as $$
  select t ~ '-----BEGIN [A-Z0-9 ]*PRIVATE KEY'
    or t ~ ('(^|[^0-9A-Za-z_])('
      || 'sk-(?=[0-9A-Za-z_-]*[0-9])[0-9A-Za-z_-]{20,}'
      || '|[sr]k_(live|test)_[0-9A-Za-z]{16,}'
      || '|whsec_[0-9A-Za-z+/=]{20,}'
      || '|gh[pousr]_(?=[0-9A-Za-z_]*[0-9])[0-9A-Za-z_]{20,}'
      || '|github_pat_(?=[0-9A-Za-z_]*[0-9])[0-9A-Za-z_]{20,}'
      || '|glpat-(?=[0-9A-Za-z_-]*[0-9])[0-9A-Za-z_-]{20,}'
      || '|A[KS]IA[0-9A-Z]{16}'
      || '|AIza[0-9A-Za-z_-]{30,}'
      || '|ya29\.[0-9A-Za-z_-]{20,}'
      || '|xox[abeprs]-[0-9A-Za-z-]{10,}'
      || '|xapp-[0-9A-Za-z-]{20,}'
      || '|sb_secret_[0-9A-Za-z_-]{20,}'
      || '|sbp_[0-9a-f]{40}'
      || '|npm_[0-9A-Za-z]{36}'
      || '|hf_[0-9A-Za-z]{30,}'
      || '|eyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,})')
    or t ~* '://[^\s/:@]*:[^\s/@]+@'
    or t ~* '(^|[^0-9a-z_])(bearer|basic)\s+(?=[0-9a-z_.~+/-]*[0-9])[0-9a-z_.~+/-]{20,}'
    or t ~* ('(password|passwd|pwd|passphrase|비밀번호)["'']?\s*[:=]\s*["'']?(?![0-9a-z_.]*\()(?![$<{[])'
      || '(?=[!#-&(-_a-~]*[a-z])(?=[!#-&(-_a-~]*[0-9])[!#-&(-_a-~]{8,}')
    or t ~* ('(api[_-]?key|access[_-]?key|secret|token|토큰)["'']?\s*[:=]\s*["'']?(?![0-9a-z_.]*\()(?![$<{[])'
      || '(?=[!#-&(-_a-~]*[a-z])(?=[!#-&(-_a-~]*[0-9][!#-&(-_a-~]*[0-9])[!#-&(-_a-~]{16,}')
  -- PostgreSQL의 \s는 줄바꿈하지 않는 공백 등을 공백으로 보지 않는다. JavaScript의 \s와 같아지게 먼저 바꾼다.
  from regexp_replace(p_text, '[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]', ' ', 'g') t
$$;

-- 도메인 오류에는 값이 실리지 않는다. 테이블의 check 오류는 행 전체가 로그와 응답에 실리므로, 글의 내용은 도메인으로만
-- 검사한다.
create domain public.instruction as text
  check (char_length(value) between 1 and 20000 and not private.has_secret(value));
-- Mac만 뜻을 아는 참조와 버전 해시. 경로, 파일 이름, 문장을 적을 수 없다.
create domain public.opaque_ref as text
  check (value ~ '^[0-9A-Za-z:_-]{1,80}$' and not private.has_secret(value));

-- 시도의 상태. packages/contract의 STATES와 같아야 한다.
create domain public.run_state as text
  check (value in ('queued', 'waiting', 'claimed', 'dispatching', 'running', 'reconciling', 'cancel_pending', 'succeeded', 'failed',
    'cancelled', 'superseded', 'closed_unknown'));

-- 테이블 --------------------------------------------------------------------

alter table public.projects
  add column retention_days integer not null default 90 check (retention_days in (30, 90, 365));
grant update (retention_days) on public.projects to authenticated;

-- 단계 입력의 공급자와 기기가 계정과 어긋나지 않게 참조한다.
alter table public.accounts add unique (id, user_id, device_id, provider);

-- 창·작업·단계 ID는 보내는 기기가 만든다. 오프라인에서 만든 지시도 같은 ID로 다시 보낼 수 있다.
-- 프로젝트와 계정은 기록이 남아 있으면 지울 수 없다(cascade를 붙이지 않은 이유). 그래야 클라이언트에 허용된 행 삭제로
-- 실행 중인 작업까지 지우지 못한다. auth.users에서 바로 이어지는 cascade는 사용자 삭제가 이 제약에 걸리지 않게 한다.
create table public.windows (
  id uuid primary key,
  user_id uuid not null references auth.users on delete cascade,
  project_id uuid not null,
  created_at timestamptz not null default now(),
  unique (id, project_id, user_id),
  foreign key (project_id, user_id) references public.projects (id, user_id)
);
create index on public.windows (project_id);

create table public.tasks (
  id uuid primary key,
  user_id uuid not null,
  project_id uuid not null,
  window_id uuid not null,
  last_seq integer not null default 0,
  created_at timestamptz not null default now(),
  unique (id, project_id, user_id),
  foreign key (window_id, project_id, user_id) references public.windows (id, project_id, user_id) on delete cascade
);
create index on public.tasks (window_id);

create table public.steps (
  id uuid primary key,
  user_id uuid not null,
  project_id uuid not null,
  task_id uuid not null,
  created_at timestamptz not null default now(),
  unique (id, task_id, project_id, user_id),
  foreign key (task_id, project_id, user_id) references public.tasks (id, project_id, user_id) on delete cascade
);
create index on public.steps (task_id);

-- 단계의 입력 버전. 넣은 뒤에는 바꾸지 않는다.
create table public.step_inputs (
  step_id uuid not null references public.steps on delete cascade,
  input_version integer not null check (input_version >= 1),
  user_id uuid not null references auth.users on delete cascade,
  provider text not null check (provider in ('codex', 'claude')),
  mode text not null check (mode in ('write', 'readonly')),
  account_id uuid not null,
  location text not null check (location = 'mac'),
  device_id uuid not null,
  scope_ref public.opaque_ref not null,
  base_version public.opaque_ref not null,
  check_set_ref public.opaque_ref not null,
  deadline timestamptz not null,
  instruction public.instruction not null,
  created_at timestamptz not null default now(),
  primary key (step_id, input_version),
  foreign key (account_id, user_id, device_id, provider) references public.accounts (id, user_id, device_id, provider)
);
create index on public.step_inputs (account_id);

-- 시도. 단계가 작업과 소유자를 정하므로 (단계, 버전, 시도)가 규격 2장의 실행 키다.
-- session_ref는 Mac이 새로 만든 임의 값이다. 공급자의 실제 세션 ID는 받지 않는다.
create table public.runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  project_id uuid not null,
  task_id uuid not null,
  step_id uuid not null,
  input_version integer not null,
  attempt integer not null default 1 check (attempt >= 1),
  state public.run_state not null default 'queued',
  code text check (code ~ '^[A-Z_]{1,32}$'),
  seq integer not null default 0,
  session_ref uuid unique,
  created_at timestamptz not null default now(),
  ended_at timestamptz,
  unique (id, task_id),
  unique (step_id, input_version, attempt),
  check ((ended_at is not null) = (state in ('succeeded', 'failed', 'cancelled', 'superseded', 'closed_unknown'))),
  foreign key (step_id, task_id, project_id, user_id) references public.steps (id, task_id, project_id, user_id) on delete cascade,
  foreign key (step_id, input_version) references public.step_inputs on delete cascade
);
create unique index runs_one_active on public.runs (step_id) where ended_at is null;
create index on public.runs (task_id);

-- 작업별 순번. event_id는 실행기가 보낸 사건에만 있다.
create table public.run_events (
  task_id uuid not null,
  seq integer not null,
  run_id uuid not null,
  event_id uuid,
  state public.run_state not null,
  code text check (code ~ '^[A-Z_]{1,32}$'),
  created_at timestamptz not null default now(),
  primary key (task_id, seq),
  unique (run_id, event_id),
  foreign key (run_id, task_id) references public.runs (id, task_id) on delete cascade
);

-- 승인 요청. 계정·단계·버전·범위는 run_id가 가리키는 입력에 고정돼 있다. target_ref는 병합할 버전처럼 시도 말고 따로
-- 정해야 하는 대상이다. 결정과 소비는 B04에서 더한다.
create table public.approvals (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.runs on delete cascade,
  binding_ref uuid not null unique default gen_random_uuid(),
  action text not null check (action in ('extra_cost', 'send', 'publish', 'pay', 'delete_source', 'merge', 'deploy', 'expand_permission')),
  target_ref public.opaque_ref,
  cost text not null check (cost in ('included', 'extra', 'unknown')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on public.approvals (run_id);

-- 결과 요약. 쓰기는 변경 파일과 검사 수, 읽기 전용은 의견 수만 채운다.
create table public.result_summaries (
  run_id uuid primary key references public.runs on delete cascade,
  version public.opaque_ref not null,
  checked_version public.opaque_ref not null,
  verified boolean not null,
  merge text not null default 'held' check (merge = 'held'),
  changed_files integer check (changed_files >= 0),
  required integer check (required >= 0),
  passed integer check (passed >= 0),
  failed integer check (failed >= 0),
  unchanged boolean,
  findings integer check (findings >= 0),
  blocking integer check (blocking between 0 and findings),
  created_at timestamptz not null default now(),
  check ((num_nonnulls(changed_files, required, passed, failed), num_nonnulls(unchanged, findings, blocking)) in ((4, 0), (0, 3)))
);

-- 처리한 요청 ID. 내용은 남기지 않고 만들어진 시도만 가리킨다.
create table private.requests (
  user_id uuid not null references auth.users on delete cascade,
  id uuid not null,
  -- 규격의 연산 가운데 상태를 바꾸는 것.
  op text not null check (op in ('submit', 'claim', 'dispatch', 'progress', 'result', 'cancelResult', 'error', 'decide', 'cancel',
    'confirmStopped', 'retry')),
  run_id uuid not null references public.runs on delete cascade,
  primary key (user_id, id)
);
create index on private.requests (run_id);

-- 감사 기록. 주체(기기), 대상, 시각, 결과만 남긴다. 작업이 만들어지지 않은 거부는 task_id가 없다.
create table private.audit_log (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  project_id uuid not null,
  task_id uuid references public.tasks on delete cascade,
  device_id uuid not null references public.devices on delete cascade,
  action text not null check (action ~ '^[a-z_]{1,32}$'),
  target_id uuid not null,
  result text not null check (result ~ '^[A-Z_]{1,32}$'),
  created_at timestamptz not null default now(),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade
);
create index on private.audit_log (task_id);
create index on private.audit_log (project_id);

-- 기록을 지운 단계. 뒤늦게 다시 온 요청이 지운 작업을 되살려 두 번 실행하지 않게 막는다. 기한은 그 단계의 입력 버전 가운데
-- 가장 늦은 것이고, 지나면 expire_records가 행을 지운다. 그 뒤의 원래 요청은 기한 검사가 막는다.
-- shortcut: 기한에 상한이 없어 먼 미래의 기한을 보내면 행도 그만큼 남는다. 행이 쌓이는 것이 확인되면 기한에 상한을 둔다.
create table private.deleted_steps (
  user_id uuid not null references auth.users on delete cascade,
  step_id uuid not null,
  deadline timestamptz not null,
  primary key (user_id, step_id)
);

alter table public.windows enable row level security;
alter table public.tasks enable row level security;
alter table public.steps enable row level security;
alter table public.step_inputs enable row level security;
alter table public.runs enable row level security;
alter table public.run_events enable row level security;
alter table public.approvals enable row level security;
alter table public.result_summaries enable row level security;
alter table private.requests enable row level security;
alter table private.audit_log enable row level security;
alter table private.deleted_steps enable row level security;

-- 큐 ------------------------------------------------------------------------

-- 메시지는 {"stepId": 단계 ID}뿐이다. pgmq 스키마는 API에 내놓지 않는다. Mac은 next_steps로 자기 몫만 받는다.
select pgmq.create('steps');
alter table pgmq.q_steps enable row level security;
alter table pgmq.a_steps enable row level security;

-- 단계가 어떤 경로로 지워지든 지운 단계로 적고 메시지도 지운다. 큐에는 외래 키가 없다. 입력이 함께 지워지기 전에 기한을 읽어야
-- 하므로 before다. 사용자를 지울 때는 적지 않는다.
create function private.forget_step() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into private.deleted_steps (user_id, step_id, deadline)
    select old.user_id, old.id, max(i.deadline) from public.step_inputs i
    where i.step_id = old.id and exists (select 1 from auth.users u where u.id = old.user_id)
    having max(i.deadline) > clock_timestamp();
  delete from pgmq.q_steps q where q.message ->> 'stepId' = old.id::text;
  return old;
end
$$;
create trigger forget_step before delete on public.steps for each row execute function private.forget_step();

-- 상태 전이를 기록하는 유일한 곳. 작업의 순번을 올리고 큐를 상태에 맞춘다. 큐에는 queued인 단계만 단계마다 하나 남는다.
create function private.record_event(p_run_id uuid, p_state text, p_code text default null, p_event_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs;
  v_seq integer;
begin
  select r.* into strict v_run from public.runs r where r.id = p_run_id;
  update public.tasks t set last_seq = t.last_seq + 1 where t.id = v_run.task_id returning t.last_seq into v_seq;
  update public.runs r
    set state = p_state, code = p_code, seq = v_seq,
      ended_at = case when p_state in ('succeeded', 'failed', 'cancelled', 'superseded', 'closed_unknown') then now() end
    where r.id = p_run_id;
  insert into public.run_events (task_id, seq, run_id, event_id, state, code)
    values (v_run.task_id, v_seq, p_run_id, p_event_id, p_state, p_code);
  delete from pgmq.q_steps q where q.message ->> 'stepId' = v_run.step_id::text;
  if p_state = 'queued' then
    perform pgmq.send('steps', jsonb_build_object('stepId', v_run.step_id));
  end if;
end
$$;

-- 요청 읽기 -----------------------------------------------------------------

-- 서버가 받는 필드와 형식의 전부. packages/contract의 REQUESTS와 같아야 한다. 새 연산은 '<연산>_request' 타입을 더한다.
create type private.submit_request as (
  v integer, op text, id uuid,
  "projectId" uuid, "windowId" uuid, "taskId" uuid, "stepId" uuid, "inputVersion" integer,
  provider text, mode text, "accountId" uuid, location text, "deviceId" uuid,
  "scopeRef" public.opaque_ref, "baseVersion" public.opaque_ref, "checkSetRef" public.opaque_ref,
  deadline text, instruction public.instruction
);
create type private.resolve_request as (v integer, op text, id uuid, "stepId" uuid, "deviceId" uuid);
create type private.lookup_request as (v integer, op text, id uuid, "runId" uuid, "afterSeq" integer);

-- 정한 필드가 빠짐없이 맞는 형식으로 왔는지 본다. 통과하면 null이다. 변환 오류의 문구와 로그에는 받은 값이 실리므로
-- 모두 여기서 붙잡고 코드만 답한다. json으로 받는 것도 같은 이유다. jsonb로 받으면 함수에 닿기 전에 변환 오류가 난다.
create function private.request_error(p_op text, p_body json) returns text
language plpgsql set search_path = '' as $$
declare
  v_type regclass := format('private.%I', p_op || '_request')::regclass;
  v_body jsonb;
  v_row record;
begin
  v_body := p_body::jsonb;
  if jsonb_typeof(v_body -> 'v') = 'number' and v_body -> 'v' <> '1' then
    return 'UNSUPPORTED_VERSION';
  end if;
  if v_body ->> 'op' is distinct from p_op
    or (select count(*) from jsonb_object_keys(v_body))
      <> (select count(*) from pg_attribute a where a.attrelid = v_type and a.attnum > 0 and not a.attisdropped)
    or exists (
      select 1 from pg_attribute a
      where a.attrelid = v_type and a.attnum > 0 and not a.attisdropped
        and jsonb_typeof(v_body -> a.attname::text) is distinct from
          case when a.atttypid = 'integer'::regtype then 'number' else 'string' end
    )
  then
    return 'INVALID_REQUEST';
  end if;
  execute format('select (jsonb_populate_record(null::%s, $1)).*', v_type) into v_row using v_body;
  return null;
exception when data_exception or check_violation then
  return 'INVALID_REQUEST';
end
$$;

-- 거부 응답에 돌려줄 요청 ID. UUID가 아니면 받은 글을 되돌려 주지 않고 null로 둔다.
create function private.request_id(p_body json) returns uuid
language plpgsql immutable set search_path = '' as $$
begin
  -- 변환할 수 없는 글자(\u0000)가 한 곳이라도 있으면 json 연산자가 모두 실패하므로 글에서 바로 찾는다.
  return substring(p_body::text from '"id"\s*:\s*"([0-9A-Fa-f-]{36})"')::uuid;
exception when data_exception then
  return null;
end
$$;

-- 읽을 권한이 있는 기존 시도의 거부에만 p_run을 넘겨 상태와 순번을 함께 알린다.
create function private.rejection(p_id uuid, p_code text, p_run public.runs default null) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('id', p_id, 'code', p_code)
    || case when (p_run).id is null then '{}' else jsonb_build_object('state', (p_run).state, 'seq', (p_run).seq) end
$$;

create function private.run_status(p_id uuid, p_run public.runs) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('id', p_id, 'runId', (p_run).id, 'attempt', (p_run).attempt,
    'seq', (p_run).seq, 'state', (p_run).state, 'code', (p_run).code))
$$;

-- 지금 이 프로젝트에서 이 계정과 Mac이 이 모드로 일할 수 있는지 답한다.
-- 어느 폴더인지는 scopeRef를 푸는 Mac만 알므로, 서버는 그 Mac에 연결된 프로젝트 폴더가 있는지까지 본다.
create function private.can_run(p_project_id uuid, p_account_id uuid, p_device_id uuid, p_mode text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.project_folders f
    where f.project_id = p_project_id and f.device_id = p_device_id and f.user_id = auth.uid()
      and public.project_allows(p_project_id, p_account_id, f.id, case p_mode when 'write' then 'edit' else 'read' end)
  )
$$;

-- 접수와 조회 ---------------------------------------------------------------

-- 규격 2장의 접수 판정. 부르는 쪽이 잠금을 얻고 기기와 형식을 확인한다.
create function private.accept_submit(p private.submit_request) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_request private.requests;
  v_run public.runs;
begin
  -- 프로젝트와 계정의 행 삭제는 사용자 잠금을 거치지 않는다. 먼저 붙잡아, 겹친 삭제가 끝난 뒤의 상태로 권한을 본다.
  perform 1 from public.projects j where j.id = p."projectId" and j.user_id = auth.uid() for key share;
  perform 1 from public.accounts a where a.id = p."accountId" and a.user_id = auth.uid() for key share;
  -- 재전송에도 지금 권한을 다시 본다.
  if not private.can_run(p."projectId", p."accountId", p."deviceId", p.mode) then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;

  select q.* into v_request from private.requests q where q.user_id = auth.uid() and q.id = p.id;
  select r.* into v_run from public.runs r
    where r.step_id = p."stepId" and r.input_version = p."inputVersion" and r.attempt = 1 and r.user_id = auth.uid();
  if v_request.id is not null and (v_request.op <> 'submit' or v_request.run_id is distinct from v_run.id) then
    return private.rejection(p.id, 'ID_CONFLICT');
  end if;
  if v_run.id is not null then
    if not exists (
      select 1
      from public.step_inputs i join public.tasks t on t.id = v_run.task_id
      where i.step_id = v_run.step_id and i.input_version = v_run.input_version
        and (t.project_id, t.window_id, t.id) = (p."projectId", p."windowId", p."taskId")
        and (i.provider, i.mode, i.account_id, i.location, i.device_id) = (p.provider, p.mode, p."accountId", p.location, p."deviceId")
        and (i.scope_ref, i.base_version, i.check_set_ref) = (p."scopeRef", p."baseVersion", p."checkSetRef")
        and i.deadline = p.deadline::timestamptz and i.instruction = p.instruction
    ) then
      return private.rejection(p.id, 'ID_CONFLICT');
    end if;
    insert into private.requests (user_id, id, op, run_id) values (auth.uid(), p.id, 'submit', v_run.id) on conflict do nothing;
    return private.run_status(p.id, v_run);
  end if;

  if exists (select 1 from private.deleted_steps d where d.user_id = auth.uid() and d.step_id = p."stepId") then
    return private.rejection(p.id, 'ALREADY_FINISHED');
  end if;
  -- 이미 있는 ID가 다른 프로젝트나 창, 작업의 것이거나 계정의 공급자가 다르면 연결하지 않는다.
  if exists (select 1 from public.windows w where w.id = p."windowId" and w.project_id <> p."projectId")
    or exists (select 1 from public.tasks t where t.id = p."taskId" and (t.project_id, t.window_id) <> (p."projectId", p."windowId"))
    or exists (select 1 from public.steps s where s.id = p."stepId" and (s.project_id, s.task_id) <> (p."projectId", p."taskId"))
    or not exists (select 1 from public.accounts a where a.id = p."accountId" and a.provider = p.provider)
  then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;
  -- now()는 잠금을 기다리기 전의 시각이다. 그사이 기한이 지나 deleted_steps에 남지 않은 요청이 통과하지 않게 지금 시각을 본다.
  if p.deadline::timestamptz <= clock_timestamp() then
    return private.rejection(p.id, 'INVALID_REQUEST');
  end if;

  select r.* into v_run from public.runs r
    where r.step_id = p."stepId" order by r.input_version desc, r.attempt desc limit 1;
  if p."inputVersion" <> coalesce(v_run.input_version, 0) + 1 then
    return private.rejection(p.id, 'STALE_INPUT', v_run);
  end if;
  if v_run.state in ('dispatching', 'running', 'reconciling', 'cancel_pending') then
    -- 호출했을 수 있는 시도가 끝났는지 먼저 확인해야 한다.
    return private.rejection(p.id, 'RESULT_UNKNOWN', v_run);
  elsif v_run.state in ('succeeded', 'cancelled') or exists (
    -- 취소를 요청한 단계는 어떻게 끝났든 다시 시작하지 않는다.
    select 1 from public.run_events e join public.runs r on r.id = e.run_id
    where r.step_id = p."stepId" and e.state = 'cancel_pending'
  ) then
    return private.rejection(p.id, 'ALREADY_FINISHED', v_run);
  elsif v_run.state in ('queued', 'waiting', 'claimed') then
    perform private.record_event(v_run.id, 'superseded');
  end if;

  insert into public.windows (id, user_id, project_id) values (p."windowId", auth.uid(), p."projectId") on conflict do nothing;
  insert into public.tasks (id, user_id, project_id, window_id)
    values (p."taskId", auth.uid(), p."projectId", p."windowId") on conflict do nothing;
  insert into public.steps (id, user_id, project_id, task_id)
    values (p."stepId", auth.uid(), p."projectId", p."taskId") on conflict do nothing;
  insert into public.step_inputs (step_id, input_version, user_id, provider, mode, account_id, location, device_id,
      scope_ref, base_version, check_set_ref, deadline, instruction)
    values (p."stepId", p."inputVersion", auth.uid(), p.provider, p.mode, p."accountId", p.location, p."deviceId",
      p."scopeRef", p."baseVersion", p."checkSetRef", p.deadline::timestamptz, p.instruction);
  insert into public.runs (user_id, project_id, task_id, step_id, input_version)
    values (auth.uid(), p."projectId", p."taskId", p."stepId", p."inputVersion") returning * into v_run;
  perform private.record_event(v_run.id, 'queued');
  insert into private.requests (user_id, id, op, run_id) values (auth.uid(), p.id, 'submit', v_run.id);
  perform private.notify_devices(auth.uid(), 'tasks_changed');
  select r.* into v_run from public.runs r where r.id = v_run.id;
  return private.run_status(p.id, v_run);
end
$$;

-- 지시 접수. 등록된 브라우저만 보낸다. Mac에 있는 에이전트가 스스로 새 지시를 만들지 못하게 한다.
create function public.submit(json) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_device_id uuid;
  v_error text;
  p private.submit_request;
  v_response jsonb;
begin
  perform private.lock_user();
  v_device_id := private.current_device_id('browser');
  if v_device_id is null then
    return private.rejection(private.request_id($1), 'ACCESS_DENIED');
  end if;
  v_error := private.request_error('submit', $1);
  if v_error is not null then
    return private.rejection(private.request_id($1), v_error);
  end if;
  p := jsonb_populate_record(null::private.submit_request, $1::jsonb);
  if p."inputVersion" < 1 or p.provider not in ('codex', 'claude') or p.mode not in ('write', 'readonly') or p.location <> 'mac'
    or p.deadline !~ '^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,3})?Z$'
    or not pg_input_is_valid(p.deadline, 'timestamptz')
  then
    return private.rejection(p.id, 'INVALID_REQUEST');
  end if;

  v_response := private.accept_submit(p);
  insert into private.audit_log (user_id, project_id, task_id, device_id, action, target_id, result)
    select j.user_id, j.id, (select t.id from public.tasks t where t.id = p."taskId" and t.project_id = j.id),
      v_device_id, 'submit', p."stepId", case when v_response ? 'runId' then 'OK' else v_response ->> 'code' end
    from public.projects j where j.id = p."projectId" and j.user_id = auth.uid();
  return v_response;
end
$$;
grant execute on function public.submit(json) to authenticated;

-- 지정된 Mac이 단계 ID로 최신 시도와 입력을 받는다. 상태와 순번은 바꾸지 않는다. 입력은 선점할 수 있을 때만 준다.
create function public.resolve(json) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_device_id uuid := private.current_device_id('mac');
  v_error text := private.request_error('resolve', $1);
  p private.resolve_request;
  v_run public.runs;
  i public.step_inputs;
begin
  if v_device_id is null then
    return private.rejection(private.request_id($1), 'ACCESS_DENIED');
  end if;
  if v_error is not null then
    return private.rejection(private.request_id($1), v_error);
  end if;
  p := jsonb_populate_record(null::private.resolve_request, $1::jsonb);
  select r.* into v_run from public.runs r
    where r.step_id = p."stepId" and r.user_id = auth.uid() order by r.input_version desc, r.attempt desc limit 1;
  select s.* into i from public.step_inputs s where s.step_id = v_run.step_id and s.input_version = v_run.input_version;
  if p."deviceId" <> v_device_id or i.device_id is distinct from v_device_id
    or not private.can_run(v_run.project_id, i.account_id, i.device_id, i.mode)
  then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;
  return private.run_status(p.id, v_run) || case when v_run.state = 'queued' and i.deadline > now() then
    jsonb_build_object('input', jsonb_build_object(
      'projectId', v_run.project_id, 'windowId', (select t.window_id from public.tasks t where t.id = v_run.task_id),
      'taskId', v_run.task_id, 'stepId', i.step_id, 'inputVersion', i.input_version,
      'provider', i.provider, 'mode', i.mode, 'accountId', i.account_id, 'location', i.location, 'deviceId', i.device_id,
      'scopeRef', i.scope_ref, 'baseVersion', i.base_version, 'checkSetRef', i.check_set_ref,
      'deadline', to_char(i.deadline at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'instruction', i.instruction))
    else '{}' end;
end
$$;
grant execute on function public.resolve(json) to authenticated;

-- 시도의 상태와 afterSeq 다음 기록. 브라우저는 자기 작업을, Mac은 자기에게 지정된 시도만 본다. 지시문은 돌려주지 않는다.
-- 승인 대기 정보는 B04, 조회 구간 번호는 R01에서 더한다.
create function public.lookup(json) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_device_id uuid := private.current_device_id();
  v_error text := private.request_error('lookup', $1);
  p private.lookup_request;
  v_run public.runs;
begin
  if v_device_id is null then
    return private.rejection(private.request_id($1), 'ACCESS_DENIED');
  end if;
  if v_error is not null then
    return private.rejection(private.request_id($1), v_error);
  end if;
  p := jsonb_populate_record(null::private.lookup_request, $1::jsonb);
  if p."afterSeq" < 0 then
    return private.rejection(p.id, 'INVALID_REQUEST');
  end if;
  select r.* into v_run
    from public.runs r
    join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
    where r.id = p."runId" and r.user_id = auth.uid()
      and (i.device_id = v_device_id or private.current_device_id('browser') is not null);
  if not found then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;
  return private.run_status(p.id, v_run) - 'runId' - 'attempt' || jsonb_build_object('events', coalesce(
    (select jsonb_agg(jsonb_strip_nulls(jsonb_build_object('seq', e.seq, 'state', e.state, 'code', e.code)) order by e.seq)
      from public.run_events e where e.run_id = v_run.id and e.seq > p."afterSeq"),
    '[]'));
end
$$;
grant execute on function public.lookup(json) to authenticated;

-- 요청한 Mac에 지정된 대기 단계의 ID를 큐에서 받는다. 받은 단계는 30초 동안 다시 주지 않고, 그 안에 선점하지 않으면 또 준다.
-- 기록 삭제도 큐의 행을 여러 개 잠근다. 순서가 어긋나 교착하지 않게, 다른 요청이 잠근 행은 기다리지 않고 건너뛴다.
create function public.next_steps() returns setof uuid
language sql security definer set search_path = '' as $$
  with picked as materialized (
    select q.msg_id, r.step_id
      from pgmq.q_steps q
      join public.runs r on r.step_id = (q.message ->> 'stepId')::uuid and r.state = 'queued'
      join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.device_id = (select private.current_device_id('mac')) and q.vt <= clock_timestamp()
      order by q.msg_id
      for update of q skip locked
  )
  update pgmq.q_steps q
    set vt = clock_timestamp() + interval '30 seconds', read_ct = q.read_ct + 1
    from picked where q.msg_id = picked.msg_id
    returning picked.step_id
$$;
grant execute on function public.next_steps() to authenticated;

-- 보관과 삭제 ---------------------------------------------------------------

-- 프로젝트의 서버 기록을 감사 기록까지 지운다. 끝나지 않은 작업과 승인 요청도 함께 없애고, 기한이 남은 단계의 ID와 기한만
-- deleted_steps에 남긴다. 호출했을 수 있는 시도가
-- 있으면 결과를 잃으므로 거부한다. 프로젝트, 계정, 폴더 설정은 남는다.
create function public.delete_project_records(p_project_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  if not exists (select 1 from public.projects p where p.id = p_project_id and p.user_id = auth.uid()) then
    raise exception 'PROJECT_NOT_FOUND';
  end if;
  if exists (
    select 1 from public.runs r
    where r.project_id = p_project_id and r.state in ('dispatching', 'running', 'reconciling', 'cancel_pending')
  ) then
    raise exception 'TASK_RUNNING';
  end if;
  delete from public.windows w where w.project_id = p_project_id;
  delete from private.audit_log a where a.project_id = p_project_id;
  perform private.notify_devices(auth.uid(), 'tasks_changed');
end
$$;
grant execute on function public.delete_project_records(uuid) to authenticated;

-- 보관 기간이 지난 기록을 지운다. 기간은 작업의 마지막 시도가 끝난 시각부터 세고, 끝나지 않은 시도가 있으면 지우지 않는다.
-- 시험은 p_now에 미래 시각을 넘긴다.
create function private.expire_records(p_now timestamptz default now()) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid;
begin
  for v_user_id in select distinct p.user_id from public.projects p loop
    -- lock_user와 같은 잠금. 만료된 작업에 새 시도가 접수되는 순간과 겹치지 않게 한다.
    perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));
    delete from public.tasks t using public.projects p
      where p.id = t.project_id and p.user_id = v_user_id
        and not exists (select 1 from public.runs r where r.task_id = t.id and r.ended_at is null)
        and (select max(r.ended_at) from public.runs r where r.task_id = t.id) <= p_now - make_interval(days => p.retention_days);
    delete from public.windows w using public.projects p
      where p.id = w.project_id and p.user_id = v_user_id
        and not exists (select 1 from public.tasks t where t.window_id = w.id);
    delete from private.audit_log a using public.projects p
      where p.id = a.project_id and p.user_id = v_user_id and a.task_id is null
        and a.created_at <= p_now - make_interval(days => p.retention_days);
  end loop;
  delete from private.deleted_steps d where d.deadline <= p_now;
end
$$;

select cron.schedule('records-expiry', '15 * * * *', 'select private.expire_records()');
select cron.schedule(
  'cron-history-cleanup',
  '30 0 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$
);
