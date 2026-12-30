-- R01 실행기의 보고, 대기 해제, 종료 확인, 새 시도와 저장소 신뢰. 규격은 docs/connector-contract.md 3~5장이다.
--
-- 실행기의 보고(progress, result, error, cancelResult)는 private.accept_report 한 곳에서 판정한다. 사건 ID를 가장 먼저 대조하고, 그다음에
-- 선점 번호와 세션을 본다. 같은 사건에는 처음 판정을 그대로 답하므로 늦거나 겹친 보고가 새 결과를 덮지 못한다.
--
-- '이미 있는 함수 고치기'의 함수는 앞선 마이그레이션의 정의에 필요한 줄만 바꾼 것이다.

-- 테이블 --------------------------------------------------------------------

-- 사용자가 브라우저에서 '신뢰함'으로 등록한 참조. Mac의 folders.json에서 폴더 하나를 가리키며 경로는 서버가 모른다. 비어 있으면 신뢰하지
-- 않는다. 그 전에 연결한 폴더도 모두 신뢰하지 않음에서 시작한다. insert와 update 권한을 주지 않아 trust_folder로만 바뀐다.
-- 브라우저가 폴더를 더할 때도 열의 검사가 돈다. opaque_ref는 API 역할이 부를 수 없는 has_secret을 쓰므로 비밀값은 trust_folder가 본다.
alter table public.project_folders add column scope_ref text check (scope_ref ~ '^[0-9A-Za-z:_-]{1,80}$');
-- 같은 참조가 두 줄이면 한 줄의 신뢰를 거둬도 다른 줄로 실행된다.
alter table public.project_folders add unique (project_id, device_id, scope_ref);

-- 실행기가 결과를 확인할 수 없다고 보고한 조회 구간. 구간 번호는 그 구간을 연 사건의 순번이라 runs.seq와 같을 때만 유효하고,
-- 상태가 바뀌거나 진행이 확인되면 순번이 올라 저절로 무효가 된다.
alter table public.runs add column looked_up_seq integer;

-- claim이 받은 선점 번호. 다시 온 요청에 그 뒤의 선점을 알리지 않는다.
alter table private.requests add column epoch integer;

-- 받아들인 보고와 그때의 판정. digest는 요청 ID를 뺀 본문의 해시이며, 같은 사건인지 대조하는 데만 쓴다.
create table private.reports (
  run_id uuid not null references public.runs on delete cascade,
  event_id uuid not null,
  digest bytea not null,
  seq integer not null,
  state public.run_state not null,
  code text check (code ~ '^[A-Z_]{1,32}$'),
  primary key (run_id, event_id)
);
alter table private.reports enable row level security;

-- 요청 형식 -----------------------------------------------------------------

create domain private.count as integer check (value >= 0);
create domain private.held as text check (value = 'held');
create domain private.phase as text check (value in ('reproduce', 'edit', 'check', 'read', 'review'));
-- packages/contract의 RUN_ERRORS와 RESULT_UNKNOWN.
create domain private.run_error as text check (value in ('ACCESS_DENIED', 'ACCOUNT_MISMATCH', 'ALREADY_FINISHED', 'APPROVAL_EXPIRED', 'AUTH_EXPIRED',
  'CANCEL_UNCONFIRMED', 'CHECK_FAILED', 'CHECK_MISSING', 'COST_UNKNOWN', 'EXTRA_COST', 'ID_CONFLICT', 'NOT_SENT', 'PROVIDER_FAILED',
  'QUOTA_EXHAUSTED', 'STALE_INPUT', 'TIMEOUT', 'VERSION_CHANGED', 'WRITE_DETECTED', 'RESULT_UNKNOWN'));

create type private.progress_request as (v integer, op text, id uuid, "runId" uuid, epoch integer, "eventId" uuid, "sessionRef" uuid, phase private.phase);
create type private.result_request as (v integer, op text, id uuid, "runId" uuid, epoch integer, "eventId" uuid, "sessionRef" uuid,
  "inputVersion" integer, version public.opaque_ref, "checkedVersion" public.opaque_ref, "checkSetRef" public.opaque_ref, summary jsonb);
create type private.error_request as (v integer, op text, id uuid, "runId" uuid, epoch integer, "eventId" uuid, code private.run_error,
  "sessionRef" uuid, "lookupSeq" integer);
create type private."confirmStopped_request" as (v integer, op text, id uuid, "runId" uuid, "inputVersion" integer, "lookupSeq" integer);
create type private.retry_request as (v integer, op text, id uuid, "runId" uuid, "inputVersion" integer);

-- 결과 요약에 받는 필드의 전부. 개수와 참·거짓뿐이라 원문을 적을 자리가 없다.
create type private.write_summary as (verified boolean, "changedFiles" private.count, required private.count, passed private.count,
  failed private.count, merge private.held);
create type private.readonly_summary as (verified boolean, unchanged boolean, findings private.count, blocking private.count, merge private.held);

-- 객체의 필드가 형식의 열과 빠짐없이 같고 값의 종류가 맞는지 답한다.
create function private.fields_match(p_type regclass, p_body jsonb, p_optional text[] default '{}') returns boolean
language sql stable set search_path = '' as $$
  with fields as (
    select a.attname::text as name, coalesce(nullif(t.typbasetype, 0), t.oid) as base
    from pg_attribute a join pg_type t on t.oid = a.atttypid
    where a.attrelid = p_type and a.attnum > 0 and not a.attisdropped and (a.attname::text <> all (p_optional) or p_body ? a.attname::text)
  )
  select (select count(*) from jsonb_object_keys(p_body)) = (select count(*) from fields)
    and not exists (
      select 1 from fields f
      where jsonb_typeof(p_body -> f.name) is distinct from case f.base
        when 'integer'::regtype then 'number' when 'boolean'::regtype then 'boolean' when 'jsonb'::regtype then 'object' else 'string' end
    )
$$;

-- 이미 있는 함수 고치기 ------------------------------------------------------

-- 바꾼 것: 필드 대조를 fields_match로 옮기고, 결과 요약과 조회 구간 번호를 확인한다.
create or replace function private.request_error(p_op text, p_body json) returns text
language plpgsql set search_path = '' as $$
declare
  v_type regclass := format('private.%I', p_op || '_request')::regclass;
  -- 생략할 수 있는 필드.
  v_optional text[] := case p_op when 'dispatch' then array['approvalId'] when 'cancelResult' then array['sessionRef']
    when 'error' then array['sessionRef', 'lookupSeq'] else array[]::text[] end;
  v_body jsonb;
  v_summary regclass;
  v_row record;
begin
  v_body := p_body::jsonb;
  if jsonb_typeof(v_body -> 'v') = 'number' and v_body -> 'v' <> '1' then
    return 'UNSUPPORTED_VERSION';
  end if;
  if v_body ->> 'op' is distinct from p_op or not private.fields_match(v_type, v_body, v_optional) then
    return 'INVALID_REQUEST';
  elsif p_op = 'error' and (v_body ? 'lookupSeq') <> (v_body ->> 'code' = 'RESULT_UNKNOWN') then
    -- 조회 구간 번호는 결과 불명 보고에만, 그리고 반드시 붙는다.
    return 'INVALID_REQUEST';
  end if;
  execute format('select (jsonb_populate_record(null::%s, $1)).*', v_type) into v_row using v_body;
  if p_op = 'result' then
    v_body := v_body -> 'summary';
    v_summary := case when v_body ? 'unchanged' then 'private.readonly_summary' else 'private.write_summary' end::regclass;
    if not private.fields_match(v_summary, v_body) then
      return 'INVALID_REQUEST';
    end if;
    execute format('select (jsonb_populate_record(null::%s, $1)).*', v_summary) into v_row using v_body;
    if (v_body ->> 'blocking')::integer > (v_body ->> 'findings')::integer then
      return 'INVALID_REQUEST';
    end if;
  end if;
  return null;
exception when data_exception or check_violation then
  return 'INVALID_REQUEST';
end
$$;

-- 바꾼 것: 프로젝트와 기기뿐 아니라 참조까지 신뢰한 폴더만 허용한다. 접수, 입력 조회, 선점, 호출, 승인, 대기 해제와 새 시도가 모두 이
-- 함수로 권한을 본다. 참조가 빈 폴더는 어떤 참조와도 같지 않다. 참조를 보지 않는 앞선 함수는 지워 부르는 곳이 남지 않게 한다.
drop function private.can_run(uuid, uuid, uuid, text);
create function private.can_run(p_project_id uuid, p_account_id uuid, p_device_id uuid, p_mode text, p_scope_ref text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.project_folders f
    where f.project_id = p_project_id and f.device_id = p_device_id and f.user_id = auth.uid() and f.scope_ref = p_scope_ref
      and public.project_allows(p_project_id, p_account_id, f.id, case p_mode when 'write' then 'edit' else 'read' end)
  )
$$;

-- 바꾼 것: 참조의 신뢰를 함께 본다.
create or replace function private.run_allowed(p_run public.runs) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.can_run((p_run).project_id, i.account_id, i.device_id, i.mode, i.scope_ref)
  from public.step_inputs i where i.step_id = (p_run).step_id and i.input_version = (p_run).input_version
$$;

-- 바꾼 것: 참조의 신뢰를 함께 본다.
create or replace function private.accept_submit(p private.submit_request) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_block text := private.account_block(p."accountId");
  v_request private.requests;
  v_run public.runs;
begin
  -- 프로젝트와 계정의 행 삭제는 사용자 잠금을 거치지 않는다. 먼저 붙잡아, 겹친 삭제가 끝난 뒤의 상태로 권한을 본다.
  perform 1 from public.projects j where j.id = p."projectId" and j.user_id = auth.uid() for key share;
  perform 1 from public.accounts a where a.id = p."accountId" and a.user_id = auth.uid() for key share;
  -- 재전송에도 지금 권한을 다시 본다.
  if not private.can_run(p."projectId", p."accountId", p."deviceId", p.mode, p."scopeRef") then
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

  if private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE');
  elsif v_block is not null then
    return private.rejection(p.id, v_block);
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

-- 바꾼 것: 참조의 신뢰를 함께 본다.
create or replace function public.resolve(json) returns jsonb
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
    or not private.can_run(v_run.project_id, i.account_id, i.device_id, i.mode, i.scope_ref)
  then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;
  return private.run_status(p.id, v_run) || case when v_run.state = 'queued' and i.deadline > now() and not private.stopped()
    and private.account_block(i.account_id) is null then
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

-- 바꾼 것: 다른 참조의 폴더가 남아 있어도, 지운 폴더의 참조로 돌던 시도에는 취소를 요청한다.
create or replace function private.cancel_revoked() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_run_id uuid;
begin
  for v_run_id in
    select r.id
      from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where r.user_id = auth.uid() and r.project_id = old.project_id
        and r.ended_at is null and r.dispatched_at is not null and r.state <> 'cancel_pending'
        and not exists (
          select 1 from public.project_accounts pa join public.project_folders f on f.project_id = pa.project_id
            where pa.project_id = r.project_id and pa.account_id = i.account_id and f.device_id = i.device_id and f.scope_ref = i.scope_ref
              and case i.mode when 'write' then 'edit' else 'read' end = any (pa.tools)
        )
  loop
    perform private.record_event(v_run_id, 'cancel_pending', 'ACCESS_DENIED');
  end loop;
  if found then
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  return null;
end
$$;

-- 지금 조회 구간을 사용자가 종료로 확인할 수 있는지 답한다. 실행기가 이 구간을 조회해 결과를 모른다고 보고했거나, 실행 기기를 해제해
-- 더 보고할 수 없을 때다. 로그아웃만 한 기기는 다시 로그인할 수 있으므로 넣지 않는다.
create function private.stop_confirmable(p_run public.runs) returns boolean
language sql stable security definer set search_path = '' as $$
  select (p_run).state in ('reconciling', 'cancel_pending') and ((p_run).looked_up_seq is not distinct from (p_run).seq or exists (
    select 1 from public.step_inputs i join public.devices d on d.id = i.device_id
    where i.step_id = (p_run).step_id and i.input_version = (p_run).input_version and d.revoked_at is not null
  ))
$$;

-- 더한 것: 조회 구간 번호. 실행기에는 항상, 브라우저에는 종료를 확인할 수 있을 때만 준다. 호출을 허용한 비용 조건은 실행기가 전송 직전에
-- 묻는 답에 싣는다. 승인을 쓰지 않은 호출은 included로 판정한 것뿐이다. 호출한 뒤에는 지정된 Mac에만 선점 번호도 싣는다. 실행 기록을 잃은
-- 실행기가 이 번호로 보고한다. 다시 호출하는 데는 쓸 수 없다.
create or replace function public.lookup(json) returns jsonb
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
    '[]')) || coalesce((
      select jsonb_build_object('pendingApproval', jsonb_strip_nulls(jsonb_build_object('approvalId', a.id, 'bindingRef', a.binding_ref,
        'action', a.action, 'targetRef', a.target_ref, 'accountId', a.account_id, 'stepId', v_run.step_id, 'inputVersion', a.input_version,
        'scopeRef', a.scope_ref, 'cost', a.cost, 'expiresAt', private.utc(a.expires_at))))
      from public.approvals a
      where a.run_id = v_run.id and a.state = 'pending' and a.expires_at > clock_timestamp()
        and private.current_device_id('browser') is not null
    ), '{}')
    -- 조회 중에는 무엇 때문에 들어왔든 결과를 모르는 것이다. 까닭은 events에 있다.
    || case when v_run.state = 'reconciling' then jsonb_build_object('code', 'RESULT_UNKNOWN') else '{}' end
    || case when v_run.state in ('reconciling', 'cancel_pending')
      and (private.current_device_id('browser') is null or private.stop_confirmable(v_run))
      then jsonb_build_object('lookupSeq', v_run.seq) else '{}' end
    || case when v_run.state in ('dispatching', 'running', 'reconciling', 'cancel_pending') and private.current_device_id('browser') is null
      then jsonb_build_object('epoch', v_run.epoch) else '{}' end
    || case when v_run.state = 'dispatching' and private.current_device_id('browser') is null then jsonb_build_object('cost', coalesce(
      (select a.cost from public.approvals a where a.run_id = v_run.id and a.action = 'extra_cost' and a.state = 'consumed'), 'included'))
      else '{}' end;
end
$$;

-- 실행기의 보고 --------------------------------------------------------------

-- 아래 accept_* 함수는 private.handle만 부른다. handle이 잠금, 기기, 형식, 만료 정리와 시도의 소유자를 먼저 확인한다.

drop function private.accept_cancel_result(private."cancelResult_request", public.runs);

create function private.report_reply(p_op text, p_id uuid, p_seq integer, p_state text, p_code text) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('id', p_id, 'seq', p_seq, 'state', p_state, 'code', p_code)) || case
    when p_op = 'result' then jsonb_build_object('merge', 'held')
    when p_op = 'error' and p_state in ('reconciling', 'cancel_pending') then jsonb_build_object('next', 'lookup')
    else '{}' end
$$;

-- p_replay는 이 요청 ID를 이미 처리했다는 뜻이다. v_state가 null로 남으면 받아들이되 상태와 순번을 바꾸지 않는다.
create function private.accept_report(p_op text, p_body jsonb, p_run public.runs, p_replay boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := (p_body ->> 'id')::uuid;
  v_event_id uuid := (p_body ->> 'eventId')::uuid;
  v_session uuid := (p_body ->> 'sessionRef')::uuid;
  v_digest bytea := sha256(convert_to((p_body - 'id')::text, 'UTF8'));
  v_error text := p_body ->> 'code';
  v_summary jsonb := p_body -> 'summary';
  v_called boolean := p_run.state in ('dispatching', 'running', 'reconciling', 'cancel_pending');
  v_cancelled boolean := exists (select 1 from public.run_events e where e.run_id = p_run.id and e.state = 'cancel_pending');
  v_report private.reports;
  i public.step_inputs;
  v_run public.runs;
  v_state text;
  v_code text;
begin
  select e.* into v_report from private.reports e where e.run_id = p_run.id and e.event_id = v_event_id;
  if found and v_report.digest = v_digest then
    return private.report_reply(p_op, v_id, v_report.seq, v_report.state, v_report.code);
  elsif found or p_replay then
    -- 같은 사건 ID의 다른 내용이거나, 처리한 요청 ID로 새로 보고한 다른 사건이다.
    return private.rejection(v_id, 'ID_CONFLICT', p_run);
  elsif (p_body ->> 'epoch')::integer <> p_run.epoch or p_run.session_ref is not null and v_session is distinct from p_run.session_ref then
    return private.rejection(v_id, 'STALE_INPUT', p_run);
  elsif not v_called and not (p_op = 'error' and p_run.state = 'claimed') then
    -- 호출 전에는 선점을 쥔 실행기의 오류만 받는다. 끝났거나 선점 기한이 지난 시도는 바뀌지 않는다.
    return private.rejection(v_id, private.refusal_code(p_run), p_run);
  end if;
  select s.* into strict i from public.step_inputs s where s.step_id = p_run.step_id and s.input_version = p_run.input_version;

  if p_op = 'progress' then
    if (p_body ->> 'phase' in ('read', 'review')) <> (i.mode = 'readonly') then
      return private.rejection(v_id, 'INVALID_REQUEST', p_run);
    end if;
    -- 취소를 요청한 시도는 진행이 확인돼도 실행 중으로 되돌리지 않는다. 새 순번이 붙어 이전 조회 구간은 끝난다.
    v_state := case when v_cancelled then 'cancel_pending' else 'running' end;
    v_code := case when p_run.state = 'cancel_pending' then p_run.code end;

  elsif p_op = 'cancelResult' then
    if p_run.state <> 'cancel_pending' then
      return private.rejection(v_id, private.refusal_code(p_run), p_run);
    end if;
    -- 이미 끝났다는 보고만으로는 결과를 알 수 없으므로 조회로 넘긴다.
    v_state := case p_body ->> 'outcome' when 'stopped' then 'cancelled' else 'reconciling' end;
    v_code := case p_body ->> 'outcome' when 'too_late' then 'RESULT_UNKNOWN' end;

  elsif p_op = 'result' then
    if ((p_body ->> 'inputVersion')::integer, p_body ->> 'checkSetRef') is distinct from (i.input_version, i.check_set_ref::text) then
      return private.rejection(v_id, 'STALE_INPUT', p_run);
    elsif (v_summary ? 'unchanged') <> (i.mode = 'readonly') then
      return private.rejection(v_id, 'INVALID_REQUEST', p_run);
    end if;
    -- 모드에 없는 필드는 null이라 그 줄을 지나간다.
    v_code := case
      when not (v_summary ->> 'unchanged')::boolean then 'WRITE_DETECTED'
      when p_body ->> 'version' <> p_body ->> 'checkedVersion' or i.mode = 'readonly' and p_body ->> 'version' <> i.base_version then 'VERSION_CHANGED'
      when (v_summary ->> 'failed')::integer > 0 then 'CHECK_FAILED'
      when (v_summary ->> 'passed')::integer = 0 or v_summary -> 'passed' <> v_summary -> 'required' then 'CHECK_MISSING'
      when not (v_summary ->> 'verified')::boolean then 'PROVIDER_FAILED'
    end;
    v_state := case when v_code is null then 'succeeded' else 'failed' end;

  elsif v_error in ('ALREADY_FINISHED', 'APPROVAL_EXPIRED', 'ID_CONFLICT')
    -- 앞의 셋은 서버가 내리는 판정이다. 호출 전의 비용 조건은 dispatch로 알리고, 나머지는 호출한 뒤에만 일어난다.
    or not v_called and v_error in ('COST_UNKNOWN', 'EXTRA_COST', 'TIMEOUT', 'CANCEL_UNCONFIRMED', 'RESULT_UNKNOWN')
  then
    return private.rejection(v_id, 'INVALID_REQUEST', p_run);

  elsif v_error = 'RESULT_UNKNOWN' then
    if p_run.state not in ('reconciling', 'cancel_pending') or (p_body ->> 'lookupSeq')::integer <> p_run.seq then
      return private.rejection(v_id, 'STALE_INPUT', p_run);
    end if;

  elsif v_error in ('TIMEOUT', 'CANCEL_UNCONFIRMED') then
    -- 이미 조회 중이거나 취소를 기다리면 그대로 둔다.
    if p_run.state in ('dispatching', 'running') then
      v_state := 'reconciling';
      v_code := v_error;
    end if;

  elsif v_called and v_error = 'NOT_SENT' then
    -- 실행한 흔적이 있으면 미전송으로 끝내지 않는다.
    if v_session is not null or exists (select 1 from public.run_events e where e.run_id = p_run.id and e.state = 'running') then
      return private.rejection(v_id, 'RESULT_UNKNOWN', p_run);
    end if;
    v_state := case when v_cancelled then 'cancelled' else 'failed' end;
    v_code := v_error;

  else
    -- 호출 전의 인증·계정·한도는 기다리면 풀린다(requeue_waiting). 호출한 뒤에는 이미 쓴 실행이므로 기다리지 않고 끝낸다.
    v_state := case when not v_called and v_error in ('AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED') then 'waiting' else 'failed' end;
    v_code := v_error;
  end if;

  if v_called and v_session is not null and p_run.session_ref is null then
    begin
      update public.runs r set session_ref = v_session where r.id = p_run.id;
    exception when unique_violation then
      -- 다른 시도의 세션이다.
      return private.rejection(v_id, 'ID_CONFLICT', p_run);
    end;
  end if;
  -- 여기부터는 거부하지 않는다. 거부한 보고가 종료를 확인할 근거로 남으면 안 되므로 상태는 모두 이 아래에서 바꾼다.
  if v_error = 'RESULT_UNKNOWN' then
    update public.runs r set looked_up_seq = r.seq where r.id = p_run.id;
  end if;
  if v_state is not null then
    perform private.record_event(p_run.id, v_state, v_code, v_event_id);
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  if p_op = 'result' then
    insert into public.result_summaries (run_id, version, checked_version, verified, changed_files, required, passed, failed, unchanged, findings, blocking)
      select p_run.id, p_body ->> 'version', p_body ->> 'checkedVersion', (v_summary ->> 'verified')::boolean, (v_summary ->> 'changedFiles')::integer,
        (v_summary ->> 'required')::integer, (v_summary ->> 'passed')::integer, (v_summary ->> 'failed')::integer,
        (v_summary ->> 'unchanged')::boolean, (v_summary ->> 'findings')::integer, (v_summary ->> 'blocking')::integer;
  end if;
  select r.* into v_run from public.runs r where r.id = p_run.id;
  insert into private.reports (run_id, event_id, digest, seq, state, code)
    values (v_run.id, v_event_id, v_digest, v_run.seq, v_run.state, v_run.code);
  insert into private.requests (user_id, id, op, run_id) values (auth.uid(), v_id, p_op, v_run.id);
  return private.report_reply(p_op, v_id, v_run.seq, v_run.state, v_run.code);
end
$$;

-- 종료 확인과 새 시도 ----------------------------------------------------------

-- 사용자가 공식 경로에서 기존 실행이 끝난 것을 확인했다. 확인한 조회 구간이 지금 구간일 때만 닫고, 새 시도는 만들지 않는다.
create function private.accept_confirm_stopped(p private."confirmStopped_request", p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p_run.state not in ('reconciling', 'cancel_pending') then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  elsif p."inputVersion" <> p_run.input_version or p."lookupSeq" <> p_run.seq then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif not private.stop_confirmable(p_run) then
    return private.rejection(p.id, 'RESULT_UNKNOWN', p_run);
  end if;
  perform private.record_event(p_run.id, 'closed_unknown', 'RESULT_UNKNOWN');
  return private.run_response(p.id, p_run.id);
end
$$;

-- 같은 입력의 새 시도. 직전 시도 하나에 새 시도도 하나이고, 다시 요청하면 그 시도를 알린다.
create function private.accept_retry(p private.retry_request, p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_block text := private.run_block(p_run);
  v_next public.runs;
begin
  select r.* into v_next from public.runs r
    where r.step_id = p_run.step_id and r.input_version = p_run.input_version and r.attempt = p_run.attempt + 1;
  if p."inputVersion" <> p_run.input_version
    or exists (select 1 from public.runs r where r.step_id = p_run.step_id and r.input_version > p_run.input_version)
  then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif v_next.id is not null then
    return private.run_status(p.id, v_next);
  elsif p_run.state not in ('failed', 'closed_unknown') then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  elsif exists (
    -- 취소를 요청한 단계는 어떻게 끝났든 다시 시작하지 않는다.
    select 1 from public.run_events e join public.runs r on r.id = e.run_id where r.step_id = p_run.step_id and e.state = 'cancel_pending'
  ) then
    return private.rejection(p.id, 'ALREADY_FINISHED', p_run);
  elsif p_run.dispatched_at is not null and p_run.code in ('VERSION_CHANGED', 'WRITE_DETECTED') then
    -- 실행한 뒤에 사본이 달라졌다. 새 입력 버전으로 접수해야 한다.
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE', p_run);
  elsif not private.run_allowed(p_run) then
    return private.rejection(p.id, 'ACCESS_DENIED', p_run);
  elsif v_block is not null then
    return private.rejection(p.id, v_block, p_run);
  elsif exists (
    select 1 from public.step_inputs i
    where i.step_id = p_run.step_id and i.input_version = p_run.input_version and i.deadline <= clock_timestamp()
  ) then
    return private.rejection(p.id, 'TIMEOUT', p_run);
  end if;
  insert into public.runs (user_id, project_id, task_id, step_id, input_version, attempt)
    values (p_run.user_id, p_run.project_id, p_run.task_id, p_run.step_id, p_run.input_version, p_run.attempt + 1) returning * into v_next;
  perform private.record_event(v_next.id, 'queued');
  perform private.notify_devices(auth.uid(), 'tasks_changed');
  select r.* into v_next from public.runs r where r.id = v_next.id;
  return private.run_status(p.id, v_next);
end
$$;

-- 바꾼 것: 실행기의 보고는 accept_report로 넘기고, 종료 확인과 새 시도를 더하고, 다시 온 선점 요청에는 그 요청이 받은 번호만 알린다.
create or replace function private.handle(p_op text, p_body json) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := case when p_op in ('decide', 'cancel', 'confirmStopped', 'retry') then 'browser' else 'mac' end;
  v_device_id uuid;
  v_error text;
  v_body jsonb;
  v_id uuid;
  v_run public.runs;
  v_request private.requests;
  v_response jsonb;
begin
  perform private.lock_user();
  v_device_id := private.current_device_id(v_kind);
  if v_device_id is null then
    return private.rejection(private.request_id(p_body), 'ACCESS_DENIED');
  end if;
  v_error := private.request_error(p_op, p_body);
  if v_error is not null then
    return private.rejection(private.request_id(p_body), v_error);
  end if;
  v_body := p_body::jsonb;
  v_id := (v_body ->> 'id')::uuid;
  if least((v_body ->> 'epoch')::integer, (v_body ->> 'inputVersion')::integer, (v_body ->> 'lookupSeq')::integer) < 1 then
    return private.rejection(v_id, 'INVALID_REQUEST');
  end if;

  perform private.settle(auth.uid(), clock_timestamp());
  select r.* into v_run
    from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
    where r.id = (v_body ->> 'runId')::uuid and r.user_id = auth.uid() and (v_kind = 'browser' or i.device_id = v_device_id);
  if not found then
    return private.rejection(v_id, 'ACCESS_DENIED');
  end if;
  select q.* into v_request from private.requests q where q.user_id = auth.uid() and q.id = v_id;
  if found and (v_request.op, v_request.run_id) <> (p_op, v_run.id) then
    return private.rejection(v_id, 'ID_CONFLICT', v_run);
  elsif found and (p_op = 'cancel'
    or p_op = 'confirmStopped'
    -- 지난 선점의 재전송에 새 선점이 받은 호출 허용을 알리지 않는다.
    or p_op = 'dispatch' and (v_body ->> 'epoch')::integer = v_run.epoch)
  then
    return private.run_response(v_id, v_run.id);
  elsif found and p_op = 'claim' and v_request.epoch is distinct from v_run.epoch then
    -- 이 요청이 받은 선점은 끝났다. 그 뒤의 선점 번호를 알리면 늦게 받은 쪽이 남의 선점으로 호출할 수 있다.
    return private.rejection(v_id, private.refusal_code(v_run), v_run);
  elsif p_op in ('progress', 'result', 'error', 'cancelResult') then
    return private.accept_report(p_op, v_body, v_run, v_request.id is not null);
  end if;

  v_response := case p_op
    when 'claim' then private.accept_claim(jsonb_populate_record(null::private.claim_request, v_body), v_run, v_request.id is not null)
    when 'dispatch' then private.accept_dispatch(jsonb_populate_record(null::private.dispatch_request, v_body), v_run)
    when 'decide' then private.accept_decide(jsonb_populate_record(null::private.decide_request, v_body), v_run)
    when 'cancel' then private.accept_cancel(jsonb_populate_record(null::private.cancel_request, v_body), v_run)
    when 'confirmStopped' then private.accept_confirm_stopped(jsonb_populate_record(null::private."confirmStopped_request", v_body), v_run)
    when 'retry' then private.accept_retry(jsonb_populate_record(null::private.retry_request, v_body), v_run)
  end;
  if (select r.seq from public.runs r where r.id = v_run.id) <> v_run.seq or p_op = 'retry' and v_response ? 'runId' then
    insert into private.requests (user_id, id, op, run_id, epoch)
      select auth.uid(), v_id, p_op, r.id, r.epoch from public.runs r where r.id = v_run.id on conflict do nothing;
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  if p_op in ('dispatch', 'decide', 'cancel', 'confirmStopped', 'retry') then
    insert into private.audit_log (user_id, project_id, task_id, device_id, action, target_id, result)
      values (auth.uid(), v_run.project_id, v_run.task_id, v_device_id, case p_op when 'confirmStopped' then 'confirm_stopped' else p_op end,
        case p_op when 'decide' then (v_body ->> 'approvalId')::uuid else v_run.id end,
        case when v_response ? 'approval' and exists (
          -- 늦은 결정을 그 기기가 승인하거나 거절한 것으로 적지 않는다.
          select 1 from private.audit_log a
          where a.task_id = v_run.task_id and a.target_id = (v_body ->> 'approvalId')::uuid and a.result in ('GRANTED', 'DENIED')
        ) then 'ALREADY_DECIDED'
        -- 닫은 것과 거부한 것의 코드가 같으므로 상태를 적는다.
        when p_op = 'confirmStopped' then upper(v_response ->> 'state')
        else upper(coalesce(v_response ->> 'approval', v_response ->> 'code', v_response ->> 'state')) end);
  end if;
  return v_response;
end
$$;

create function public.progress(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('progress', $1) $$;
create function public.result(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('result', $1) $$;
create function public.error(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('error', $1) $$;
create function public."confirmStopped"(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('confirmStopped', $1) $$;
create function public.retry(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('retry', $1) $$;

-- 대기 해제 ------------------------------------------------------------------

-- 그 Mac이 한 가지 사유를 다시 확인한 뒤 부른다. 같은 사유로 기다리던 이 계정의 시도를 큐로 돌리고 그 수를 답한다. 승인을 기다리는
-- 시도는 건드리지 않는다. 큐로 돌아간 시도는 새 번호로 선점해 호출 조건을 모두 다시 확인한다.
create function public.requeue_waiting(p_account_id uuid, p_code text) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_device_id uuid;
  v_run public.runs;
  v_count integer := 0;
begin
  perform private.lock_user();
  v_device_id := private.current_device_id('mac');
  if v_device_id is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  elsif p_code is null or p_code not in ('AUTH_EXPIRED', 'ACCOUNT_MISMATCH', 'QUOTA_EXHAUSTED') then
    raise exception 'CODE_INVALID';
  elsif not exists (
    select 1 from public.accounts a where a.id = p_account_id and a.user_id = auth.uid() and a.device_id = v_device_id and a.released_at is null
  ) then
    raise exception 'ACCOUNT_NOT_FOUND';
  end if;
  perform private.settle(auth.uid(), clock_timestamp());
  if private.stopped() or private.account_block(p_account_id) is not null then
    return 0;
  end if;
  for v_run in
    select r.* from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.account_id = p_account_id and r.state = 'waiting' and r.code = p_code order by r.created_at
  loop
    if private.run_allowed(v_run) then
      perform private.record_event(v_run.id, 'queued');
      v_count := v_count + 1;
    else
      perform private.record_event(v_run.id, 'failed', 'ACCESS_DENIED');
    end if;
  end loop;
  if found then
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  return v_count;
end
$$;

-- 저장소 신뢰 -----------------------------------------------------------------

-- 브라우저만 바꾼다. 이 폴더에서 신뢰할 참조를 정하고, null이면 거둔다. 거두거나 바꾸면 그 Mac에서 앞선 참조로 접수한 이 프로젝트의 시도를
-- 호출 전이면 끝내고, 호출했을 수 있으면 취소를 요청한다. 다른 참조의 시도는 그대로 둔다.
create function public.trust_folder(p_folder_id uuid, p_scope_ref text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_old public.project_folders;
  v_run record;
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  select f.* into v_old from public.project_folders f where f.id = p_folder_id and f.user_id = auth.uid() for update;
  if not found then
    raise exception 'FOLDER_NOT_FOUND';
  end if;
  update public.project_folders f set scope_ref = p_scope_ref::public.opaque_ref where f.id = p_folder_id;
  perform private.audit_user(case when p_scope_ref is null then 'distrust_folder' else 'trust_folder' end, p_folder_id, 'OK');
  if v_old.scope_ref is not distinct from p_scope_ref then
    return;
  end if;
  for v_run in
    select r.id, r.dispatched_at is null as before_call
      from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where r.project_id = v_old.project_id and i.device_id = v_old.device_id and i.scope_ref = v_old.scope_ref
        and r.ended_at is null and r.state <> 'cancel_pending'
  loop
    perform private.record_event(v_run.id, case when v_run.before_call then 'failed' else 'cancel_pending' end, 'ACCESS_DENIED');
  end loop;
  if found then
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
end
$$;

grant execute on function public.progress(json), public.result(json), public.error(json), public."confirmStopped"(json), public.retry(json),
  public.requeue_waiting(uuid, text), public.trust_folder(uuid, text) to authenticated;
