-- B04 승인, 비용 판정과 실행 중단. 규격은 docs/connector-contract.md 4·5장이다.
--
-- 승인은 등록된 브라우저가 decide를 부를 때만 생기고 dispatch가 호출을 허용하는 트랜잭션에서 한 번만 쓴다. 지시문, 결과 요약,
-- 참조에 적힌 글을 읽어 승인으로 바꾸는 곳은 없다.
--
-- private.handle을 거치는 요청(claim, dispatch, decide, cancel, cancelResult)은 사용자 잠금을 얻고 먼저 private.settle로 지난
-- 기한·선점·승인을 정리한다. 그래서 예약 작업이 늦어도 만료된 것을 쓰지 못한다.
--
-- '이미 있는 함수 고치기'의 함수는 앞선 마이그레이션의 정의에 필요한 줄만 더한 것이다.

-- 테이블 --------------------------------------------------------------------

-- 사용자가 확인한 계정의 과금 설정. 확인하지 않은 계정은 unknown이고 구독 포함으로 보지 않는다.
alter table public.accounts
  add column billing text not null default 'unknown' check (billing in ('included', 'extra', 'unknown'));

-- epoch는 선점할 때마다 오른다. dispatched_at은 호출을 허용한 시각이고, 비어 있으면 공급자를 부른 적이 없다.
-- 이 행 형식을 기본값에 쓰는 함수(private.rejection)가 있어 기본값이 있는 열은 한 번에 더할 수 없다.
alter table public.runs
  add column epoch integer,
  add column lease_until timestamptz,
  add column dispatched_at timestamptz;
update public.runs set epoch = 0;
alter table public.runs alter column epoch set default 0, alter column epoch set not null;

-- 승인하는 사람이 본 조건을 그대로 옮겨 적는다. 단계의 입력과 하나라도 달라지면 쓸 수 없다(private.binding_holds).
-- state: 결정 전, 승인됨, 거절됨, 사용함, 만료됨, 폐기됨(수정·취소·조건 변경).
-- 지금은 추가 과금(extra_cost)만 요청하고 소비한다. 병합·발송 등은 그 동작을 만드는 작업이 요청과 소비를 더한다.
alter table public.approvals
  add column account_id uuid not null,
  add column input_version integer not null,
  add column scope_ref public.opaque_ref not null,
  add column base_version public.opaque_ref not null,
  add column state text not null default 'pending' check (state in ('pending', 'granted', 'denied', 'consumed', 'expired', 'void')),
  add column decided_by uuid references public.devices on delete cascade,
  add column consumed_at timestamptz,
  add check (state not in ('granted', 'denied', 'consumed') or decided_by is not null),
  add check ((state = 'consumed') = (consumed_at is not null));
-- 시도 하나에 살아 있는 승인은 하나다.
create unique index approvals_one_live on public.approvals (run_id) where state in ('pending', 'granted');

-- 긴급 중지. 행이 있으면 중지 중이다.
create table private.emergency_stops (
  user_id uuid primary key references auth.users on delete cascade,
  stopped_at timestamptz not null default clock_timestamp()
);
alter table private.emergency_stops enable row level security;

-- 긴급 중지와 과금 설정처럼 프로젝트에 속하지 않는 동작도 감사 기록에 남긴다.
alter table private.audit_log alter column project_id drop not null;

-- 판정에 쓰는 함수 -----------------------------------------------------------

create function private.utc(p_at timestamptz) returns text
language sql stable set search_path = '' as $$
  select to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

create function private.stopped() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from private.emergency_stops e where e.user_id = auth.uid())
$$;

-- 이 시도의 계정과 Mac이 지금도 허용되는지 답한다.
create function private.run_allowed(p_run public.runs) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.can_run((p_run).project_id, i.account_id, i.device_id, i.mode)
  from public.step_inputs i where i.step_id = (p_run).step_id and i.input_version = (p_run).input_version
$$;

-- 승인을 요청할 때의 계정, 버전, 범위가 지금 시도의 입력과 같은지 답한다.
create function private.binding_holds(p_approval public.approvals) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.runs r
    join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
    where r.id = (p_approval).run_id
      and (i.account_id, i.input_version, i.scope_ref, i.base_version)
        = ((p_approval).account_id, (p_approval).input_version, (p_approval).scope_ref, (p_approval).base_version)
  )
$$;

-- 실행기의 보고와 계정 설정이 모두 included일 때만 구독 포함이다. 하나라도 extra면 추가 과금이고 나머지는 불명이다.
create function private.judge_cost(p_reported text, p_billing text) returns text
language sql immutable set search_path = '' as $$
  select case
    when 'extra' in (p_reported, p_billing) then 'extra'
    when p_reported = 'included' and p_billing = 'included' then 'included'
    else 'unknown'
  end
$$;

-- 지금 상태에서 받을 수 없는 요청의 코드. 거부 응답에는 상태와 순번도 함께 싣는다.
create function private.refusal_code(p_run public.runs) returns text
language sql immutable set search_path = '' as $$
  select case
    when (p_run).state = 'superseded' then 'STALE_INPUT'
    when (p_run).ended_at is not null then 'ALREADY_FINISHED'
    when (p_run).state in ('dispatching', 'running', 'reconciling', 'cancel_pending') then 'RESULT_UNKNOWN'
    when (p_run).state = 'waiting' then coalesce((p_run).code, 'STALE_INPUT')
    -- 이미 선점했거나 선점 번호가 지난 요청이다.
    else 'STALE_INPUT'
  end
$$;

-- 시도의 지금 상태로 만드는 응답. 시도 번호는 접수와 입력 조회에만 싣는다.
create function private.run_response(p_id uuid, p_run_id uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select private.run_status(p_id, r) - array['runId', 'attempt'] from public.runs r where r.id = p_run_id
$$;

-- 승인을 요청한다. 살아 있는 앞선 승인은 폐기한다. 유효 시간은 요청한 때부터 병합 1시간, 나머지 30분이다.
create function private.request_approval(p_run_id uuid, p_action text, p_cost text, p_target_ref public.opaque_ref default null,
  p_now timestamptz default clock_timestamp()) returns void
language sql security definer set search_path = '' as $$
  update public.approvals a set state = 'void' where a.run_id = p_run_id and a.state in ('pending', 'granted');
  insert into public.approvals (run_id, action, target_ref, cost, expires_at, account_id, input_version, scope_ref, base_version)
    select r.id, p_action, p_target_ref, p_cost, p_now + case p_action when 'merge' then interval '1 hour' else interval '30 minutes' end,
      i.account_id, i.input_version, i.scope_ref, i.base_version
    from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
    where r.id = p_run_id;
$$;

-- 이미 있는 함수 고치기 ------------------------------------------------------

-- 더한 것: 선점 번호와 기한, 호출을 허용한 시각. 호출했거나 끝난 시도의 쓰지 않은 승인은 폐기한다.
create or replace function private.record_event(p_run_id uuid, p_state text, p_code text default null, p_event_id uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_run public.runs;
  v_seq integer;
begin
  select r.* into strict v_run from public.runs r where r.id = p_run_id;
  update public.tasks t set last_seq = t.last_seq + 1 where t.id = v_run.task_id returning t.last_seq into v_seq;
  update public.runs r
    set state = p_state, code = p_code, seq = v_seq,
      ended_at = case when p_state in ('succeeded', 'failed', 'cancelled', 'superseded', 'closed_unknown') then now() end,
      epoch = r.epoch + case when p_state = 'claimed' then 1 else 0 end,
      -- shortcut: 선점 기한은 1분으로 고정한다. R01에서 실제 조회 간격을 정할 때 맞춘다.
      lease_until = case when p_state = 'claimed' then clock_timestamp() + interval '1 minute' end,
      dispatched_at = case when p_state in ('dispatching', 'running', 'reconciling', 'cancel_pending')
        then coalesce(r.dispatched_at, clock_timestamp()) else r.dispatched_at end
    where r.id = p_run_id;
  insert into public.run_events (task_id, seq, run_id, event_id, state, code)
    values (v_run.task_id, v_seq, p_run_id, p_event_id, p_state, p_code);
  if p_state in ('dispatching', 'cancel_pending', 'succeeded', 'failed', 'cancelled', 'superseded', 'closed_unknown') then
    update public.approvals a set state = 'void' where a.run_id = p_run_id and a.state in ('pending', 'granted');
  end if;
  delete from pgmq.q_steps q where q.message ->> 'stepId' = v_run.step_id::text;
  if p_state = 'queued' then
    perform pgmq.send('steps', jsonb_build_object('stepId', v_run.step_id));
  end if;
end
$$;

-- 더한 것: 생략할 수 있는 필드.
create or replace function private.request_error(p_op text, p_body json) returns text
language plpgsql set search_path = '' as $$
declare
  v_type regclass := format('private.%I', p_op || '_request')::regclass;
  -- 생략할 수 있는 필드. 연산마다 많아야 하나다.
  v_optional text := case p_op when 'dispatch' then 'approvalId' when 'cancelResult' then 'sessionRef' else '' end;
  v_body jsonb;
  v_row record;
begin
  v_body := p_body::jsonb;
  if jsonb_typeof(v_body -> 'v') = 'number' and v_body -> 'v' <> '1' then
    return 'UNSUPPORTED_VERSION';
  end if;
  if v_body ->> 'op' is distinct from p_op
    or (select count(*) from jsonb_object_keys(v_body))
      <> (select count(*) from pg_attribute a where a.attrelid = v_type and a.attnum > 0 and not a.attisdropped
        and (a.attname <> v_optional or v_body ? v_optional))
    or exists (
      select 1 from pg_attribute a
      where a.attrelid = v_type and a.attnum > 0 and not a.attisdropped
        and (a.attname <> v_optional or v_body ? v_optional)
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

-- 더한 것: 긴급 중지 중에는 새 지시와 새 버전을 받지 않는다. 이미 접수한 요청의 재전송에는 기존 시도를 알린다.
create or replace function private.accept_submit(p private.submit_request) returns jsonb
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

  if private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE');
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

-- 더한 것: 긴급 중지 중에는 입력을 주지 않는다.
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
    or not private.can_run(v_run.project_id, i.account_id, i.device_id, i.mode)
  then
    return private.rejection(p.id, 'ACCESS_DENIED');
  end if;
  return private.run_status(p.id, v_run) || case when v_run.state = 'queued' and i.deadline > now() and not private.stopped() then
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

-- 더한 것: 긴급 중지 중에는 단계를 주지 않는다.
create or replace function public.next_steps() returns setof uuid
language sql security definer set search_path = '' as $$
  with picked as materialized (
    select q.msg_id, r.step_id
      from pgmq.q_steps q
      join public.runs r on r.step_id = (q.message ->> 'stepId')::uuid and r.state = 'queued'
      join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.device_id = (select private.current_device_id('mac')) and q.vt <= clock_timestamp()
        and not (select private.stopped())
      order by q.msg_id
      for update of q skip locked
  )
  update pgmq.q_steps q
    set vt = clock_timestamp() + interval '30 seconds', read_ct = q.read_ct + 1
    from picked where q.msg_id = picked.msg_id
    returning picked.step_id
$$;

-- 더한 것: 결정할 수 있는 브라우저에만 대기 중인 승인을 보여 준다.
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
    ), '{}');
end
$$;

-- 더한 것: 프로젝트에 속하지 않는 감사 기록은 90일 보관한다. 예약 작업끼리 잠금 순서가 어긋나지 않게 사용자 순서를 정한다.
create or replace function private.expire_records(p_now timestamptz default now()) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid;
begin
  for v_user_id in select distinct p.user_id from public.projects p order by 1 loop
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
  delete from private.audit_log a where a.project_id is null and a.created_at <= p_now - interval '90 days';
  delete from private.deleted_steps d where d.deadline <= p_now;
end
$$;

-- 더한 것: 해제한 Mac에 맡긴 시도의 처리.
create or replace function public.revoke_device(p_device_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_run record;
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null
    and private.current_device_id() is distinct from p_device_id
  then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  update public.devices d set revoked_at = now()
    where d.id = p_device_id and d.user_id = auth.uid() and d.revoked_at is null;
  if not found then
    raise exception 'DEVICE_NOT_FOUND';
  end if;
  -- 이 Mac에 맡긴 시도는 호출 전이면 끝내고, 호출했을 수 있으면 취소를 요청해 확인 대상으로 남긴다.
  for v_run in
    select r.id, r.dispatched_at is null as before_call
      from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.device_id = p_device_id and r.ended_at is null and r.state <> 'cancel_pending'
  loop
    perform private.record_event(v_run.id, case when v_run.before_call then 'failed' else 'cancel_pending' end, 'ACCESS_DENIED');
  end loop;
  if found then
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  delete from private.pairings p where p.approved_by = p_device_id;
  -- 갱신 토큰까지 폐기한다. 해제한 기기가 미리 만들어 둔 미등록 세션으로 다시 등록하지 못하도록
  -- 등록 기기에 묶이지 않은 세션도 함께 지운다. 이후 등록하려면 비밀번호나 메일로 새로 로그인하고, 신뢰하는 인증 앱으로
  -- 다중 인증을 마쳐야 한다. 해제한 기기가 승인한 인증 앱은 여기서 신뢰를 잃는다.
  delete from auth.sessions s
    where s.user_id = auth.uid()
      and not exists (select 1 from public.devices d where d.session_id = s.id and d.revoked_at is null);
  perform private.notify_devices(auth.uid(), 'devices_changed');
end
$$;

-- 만료 ----------------------------------------------------------------------

-- 한 사용자의 지난 기한, 선점, 실행 시간과 승인을 정리한다. 부르는 쪽이 그 사용자의 잠금을 먼저 얻는다.
create function private.settle(p_user_id uuid, p_now timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v record;
  v_changed boolean := false;
begin
  for v in
    select r.id, r.dispatched_at is null as before_call, i.deadline <= p_now as late
    from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
    where r.user_id = p_user_id and r.ended_at is null and (
      r.state = 'claimed' and r.lease_until <= p_now
      or (i.deadline <= p_now or r.dispatched_at <= p_now - interval '60 minutes')
        -- 시간 초과로 취소를 두 번 요청하지 않는다.
        and not exists (select 1 from public.run_events e where e.run_id = r.id and e.state = 'cancel_pending')
    )
  loop
    v_changed := true;
    if not v.before_call then
      perform private.record_event(v.id, 'cancel_pending', 'TIMEOUT');
    elsif v.late then
      perform private.record_event(v.id, 'failed', 'TIMEOUT');
    else
      perform private.record_event(v.id, 'queued');
    end if;
  end loop;

  for v in
    update public.approvals a set state = 'expired'
      from public.runs r
      where r.id = a.run_id and r.user_id = p_user_id and a.state in ('pending', 'granted') and a.expires_at <= p_now
      returning a.run_id, a.action, a.cost, a.target_ref, r.state as run_state, r.code as run_code
  loop
    v_changed := true;
    -- 호출 전이라 승인이 여전히 필요하면 새로 요청한다. 한도 소진처럼 다른 이유로 기다리면 재검사 뒤의 dispatch가 요청한다.
    if v.run_state in ('queued', 'claimed')
      or v.run_state = 'waiting' and v.run_code in ('COST_UNKNOWN', 'EXTRA_COST', 'APPROVAL_EXPIRED')
    then
      perform private.record_event(v.run_id, 'waiting', 'APPROVAL_EXPIRED');
      perform private.request_approval(v.run_id, v.action, v.cost, v.target_ref, p_now);
    end if;
  end loop;

  if v_changed then
    perform private.notify_devices(p_user_id, 'tasks_changed');
  end if;
end
$$;

-- 요청이 오지 않는 동안에도 정리한다. 시험은 p_now에 미래 시각을 넘긴다.
create function private.expire_runs(p_now timestamptz default clock_timestamp()) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid;
begin
  for v_user_id in
    select r.user_id from public.runs r where r.ended_at is null
    union
    select r.user_id from public.approvals a join public.runs r on r.id = a.run_id where a.state in ('pending', 'granted')
    order by 1
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_user_id::text, 0));
    perform private.settle(v_user_id, p_now);
  end loop;
end
$$;
select cron.schedule('runs-expiry', '* * * * *', 'select private.expire_runs()');

-- 선점, 호출 허용, 결정과 취소 -------------------------------------------------

create domain private.cost as text check (value in ('included', 'extra', 'unknown'));
create domain private.decision as text check (value in ('approve', 'deny'));
create domain private.cancel_outcome as text check (value in ('stopped', 'too_late'));

create type private.claim_request as (v integer, op text, id uuid, "runId" uuid, "deviceId" uuid);
create type private.dispatch_request as (v integer, op text, id uuid, "runId" uuid, epoch integer, cost private.cost, "approvalId" uuid);
create type private.decide_request as (v integer, op text, id uuid, "runId" uuid, "approvalId" uuid, "bindingRef" uuid, decision private.decision);
create type private.cancel_request as (v integer, op text, id uuid, "runId" uuid, "inputVersion" integer);
create type private."cancelResult_request" as (v integer, op text, id uuid, "runId" uuid, epoch integer, "eventId" uuid,
  outcome private.cancel_outcome, "sessionRef" uuid);

-- 아래 accept_* 함수는 private.handle만 부른다. handle이 잠금, 기기, 형식, 만료 정리와 시도의 소유자를 먼저 확인한다.

-- shortcut: 같은 요청 ID를 다시 보내면 그사이 새로 선점한 번호를 답할 수 있다. 호출 허용은 그래도 한 번뿐이다. R01에서 선점 요청과
-- 번호를 묶는다.
create function private.accept_claim(p private.claim_request, p_run public.runs, p_replay boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p."deviceId" <> private.current_device_id('mac') then
    return private.rejection(p.id, 'ACCESS_DENIED');
  elsif p_replay then
    if p_run.state <> 'claimed' then
      return private.rejection(p.id, private.refusal_code(p_run), p_run);
    end if;
  elsif p_run.state <> 'queued' then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  elsif private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE', p_run);
  elsif not private.run_allowed(p_run) then
    perform private.record_event(p_run.id, 'failed', 'ACCESS_DENIED');
    return private.run_response(p.id, p_run.id);
  else
    perform private.record_event(p_run.id, 'claimed');
  end if;
  return (
    select private.run_response(p.id, r.id) || jsonb_strip_nulls(jsonb_build_object('epoch', r.epoch, 'leaseUntil', private.utc(r.lease_until),
      'approvalId', (select a.id from public.approvals a where a.run_id = r.id and a.state = 'granted' and a.action = 'extra_cost')))
    from public.runs r where r.id = p_run.id
  );
end
$$;

-- 호출을 허용하고 승인을 소비하는 유일한 곳.
create function private.accept_dispatch(p private.dispatch_request, p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_cost text;
begin
  if p_run.state <> 'claimed' or p.epoch <> p_run.epoch then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  elsif private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE', p_run);
  elsif not private.run_allowed(p_run) then
    perform private.record_event(p_run.id, 'failed', 'ACCESS_DENIED');
    return private.run_response(p.id, p_run.id);
  end if;
  select private.judge_cost(p.cost, a.billing) into strict v_cost
    from public.step_inputs i join public.accounts a on a.id = i.account_id
    where i.step_id = p_run.step_id and i.input_version = p_run.input_version;
  if v_cost <> 'included' then
    update public.approvals a set state = 'consumed', consumed_at = clock_timestamp()
      where a.id = p."approvalId" and a.run_id = p_run.id and a.state = 'granted' and a.action = 'extra_cost' and a.cost = v_cost
        and private.binding_holds(a)
        -- 승인한 뒤 해제한 브라우저의 승인은 인정하지 않는다. 로그아웃은 상관없다.
        and exists (select 1 from public.devices d where d.id = a.decided_by and d.revoked_at is null);
    if not found then
      perform private.record_event(p_run.id, 'waiting', case v_cost when 'extra' then 'EXTRA_COST' else 'COST_UNKNOWN' end);
      perform private.request_approval(p_run.id, 'extra_cost', v_cost);
      return private.run_response(p.id, p_run.id);
    end if;
  end if;
  perform private.record_event(p_run.id, 'dispatching');
  return private.run_response(p.id, p_run.id);
end
$$;

create function private.accept_decide(p private.decide_request, p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v public.approvals;
begin
  select a.* into v from public.approvals a where a.id = p."approvalId" and a.run_id = p_run.id and a.binding_ref = p."bindingRef";
  if not found then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif v.state in ('granted', 'consumed', 'denied') then
    -- 첫 결정만 유효하다. 늦은 결정에는 이미 내린 결정을 알린다.
    return private.run_response(p.id, p_run.id) || jsonb_build_object('approval', case v.state when 'denied' then 'denied' else 'granted' end);
  elsif v.state = 'expired' then
    return private.rejection(p.id, 'APPROVAL_EXPIRED', p_run);
  elsif v.state = 'void' then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  end if;

  if p.decision = 'deny' then
    update public.approvals a set state = 'denied', decided_by = private.current_device_id('browser') where a.id = v.id;
    if p_run.state = 'waiting' then
      perform private.record_event(p_run.id, 'cancelled');
    else
      perform private.notify_devices(auth.uid(), 'tasks_changed');
    end if;
    return private.run_response(p.id, p_run.id) || jsonb_build_object('approval', 'denied');
  end if;

  -- 비용 말고는 그 Mac에 로컬로 연결된 세션에서 원문을 본 뒤에만 승인할 수 있다. 그 연결이 아직 없어 모두 거부한다.
  if v.action <> 'extra_cost' then
    return private.rejection(p.id, 'ACCESS_DENIED', p_run);
  elsif not private.binding_holds(v) then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif not private.run_allowed(p_run) then
    perform private.record_event(p_run.id, 'failed', 'ACCESS_DENIED');
    return private.rejection(p.id, 'ACCESS_DENIED', (select r from public.runs r where r.id = p_run.id));
  end if;
  update public.approvals a set state = 'granted', decided_by = private.current_device_id('browser') where a.id = v.id;
  perform private.record_event(p_run.id, 'queued');
  -- 중지 중에 승인해도 중지를 풀 때까지 선점할 수 없다. 화면이 그 사실을 알리도록 코드를 붙인다.
  return private.run_response(p.id, p_run.id) || jsonb_build_object('approval', 'granted')
    || case when private.stopped() then jsonb_build_object('code', 'STOP_ACTIVE') else '{}' end;
end
$$;

create function private.accept_cancel(p private.cancel_request, p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if p."inputVersion" <> p_run.input_version then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  elsif p_run.state in ('queued', 'waiting', 'claimed') then
    perform private.record_event(p_run.id, 'cancelled');
  elsif p_run.state in ('dispatching', 'running', 'reconciling') then
    perform private.record_event(p_run.id, 'cancel_pending');
  elsif p_run.state not in ('cancel_pending', 'cancelled') then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  end if;
  return private.run_response(p.id, p_run.id);
end
$$;

-- 세션 참조를 처음 연결하는 일은 progress, result와 함께 R01에서 만든다. 여기서는 이미 연결된 세션과 대조만 한다.
create function private.accept_cancel_result(p private."cancelResult_request", p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_state text := case p.outcome when 'stopped' then 'cancelled' else 'reconciling' end;
  v_event public.run_events;
begin
  if p.epoch <> p_run.epoch or p_run.session_ref is not null and p."sessionRef" is distinct from p_run.session_ref then
    return private.rejection(p.id, 'STALE_INPUT', p_run);
  end if;
  select e.* into v_event from public.run_events e where e.run_id = p_run.id and e.event_id = p."eventId";
  if found then
    if v_event.state <> v_state then
      return private.rejection(p.id, 'ID_CONFLICT', p_run);
    end if;
    return jsonb_strip_nulls(jsonb_build_object('id', p.id, 'seq', v_event.seq, 'state', v_event.state, 'code', v_event.code));
  elsif p_run.state <> 'cancel_pending' then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  end if;
  -- 이미 끝났다는 보고만으로는 결과를 알 수 없으므로 조회로 넘긴다.
  perform private.record_event(p_run.id, v_state, case p.outcome when 'too_late' then 'RESULT_UNKNOWN' end, p."eventId");
  return private.run_response(p.id, p_run.id);
end
$$;

-- 시도 하나를 다루는 요청의 공통 순서. 결정과 취소는 브라우저만, 나머지는 지정된 Mac만 한다. Mac에 있는 에이전트가 자기 승인을
-- 결정하지 못하게 하려는 것이다.
create function private.handle(p_op text, p_body json) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_kind text := case when p_op in ('decide', 'cancel') then 'browser' else 'mac' end;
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
  if coalesce(v_body ->> 'epoch', v_body ->> 'inputVersion', '1')::integer < 1 then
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
    -- 지난 선점의 재전송에 새 선점이 받은 호출 허용을 알리지 않는다.
    or p_op = 'dispatch' and (v_body ->> 'epoch')::integer = v_run.epoch)
  then
    return private.run_response(v_id, v_run.id);
  elsif found and p_op = 'cancelResult'
    -- 처리한 요청 ID로 다른 사건을 새로 보고할 수 없다. 같은 사건의 재전송은 accept_cancel_result가 사건 ID로 대조한다.
    and not exists (select 1 from public.run_events e where e.run_id = v_run.id and e.event_id = (v_body ->> 'eventId')::uuid)
  then
    return private.rejection(v_id, 'ID_CONFLICT', v_run);
  end if;

  v_response := case p_op
    when 'claim' then private.accept_claim(jsonb_populate_record(null::private.claim_request, v_body), v_run, v_request.id is not null)
    when 'dispatch' then private.accept_dispatch(jsonb_populate_record(null::private.dispatch_request, v_body), v_run)
    when 'decide' then private.accept_decide(jsonb_populate_record(null::private.decide_request, v_body), v_run)
    when 'cancel' then private.accept_cancel(jsonb_populate_record(null::private.cancel_request, v_body), v_run)
    when 'cancelResult' then private.accept_cancel_result(jsonb_populate_record(null::private."cancelResult_request", v_body), v_run)
  end;
  if (select r.seq from public.runs r where r.id = v_run.id) <> v_run.seq then
    insert into private.requests (user_id, id, op, run_id) values (auth.uid(), v_id, p_op, v_run.id) on conflict do nothing;
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  if p_op in ('dispatch', 'decide', 'cancel') then
    insert into private.audit_log (user_id, project_id, task_id, device_id, action, target_id, result)
      values (auth.uid(), v_run.project_id, v_run.task_id, v_device_id, p_op,
        case p_op when 'decide' then (v_body ->> 'approvalId')::uuid else v_run.id end,
        case when v_response ? 'approval' and exists (
          -- 늦은 결정을 그 기기가 승인하거나 거절한 것으로 적지 않는다.
          select 1 from private.audit_log a
          where a.task_id = v_run.task_id and a.target_id = (v_body ->> 'approvalId')::uuid and a.result in ('GRANTED', 'DENIED')
        ) then 'ALREADY_DECIDED'
        else upper(coalesce(v_response ->> 'approval', v_response ->> 'code', v_response ->> 'state')) end);
  end if;
  return v_response;
end
$$;

create function public.claim(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('claim', $1) $$;
create function public.dispatch(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('dispatch', $1) $$;
create function public.decide(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('decide', $1) $$;
create function public.cancel(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('cancel', $1) $$;
create function public."cancelResult"(json) returns jsonb
language sql security definer set search_path = '' as $$ select private.handle('cancelResult', $1) $$;
grant execute on function public.claim(json), public.dispatch(json), public.decide(json), public.cancel(json), public."cancelResult"(json)
  to authenticated;

-- 과금 설정과 긴급 중지 -------------------------------------------------------

create function private.audit_user(p_action text, p_target_id uuid, p_result text) returns void
language sql security definer set search_path = '' as $$
  insert into private.audit_log (user_id, device_id, action, target_id, result)
    values (auth.uid(), private.current_device_id(), p_action, p_target_id, p_result)
$$;

-- 계정이 구독 안에서 쓰이는지 정한다. 승인 없이 실행할지를 가르는 값이므로 브라우저만 바꾸고 감사 기록을 남긴다.
create function public.set_billing(p_account_id uuid, p_billing text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  update public.accounts a set billing = p_billing where a.id = p_account_id and a.user_id = auth.uid();
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND';
  end if;
  perform private.audit_user('set_billing', p_account_id, upper(p_billing));
end
$$;
grant execute on function public.set_billing(uuid, text) to authenticated;

-- 중지 여부와 세 묶음(S05). 막음: 호출 전 시도와 아직 쓰지 않은 승인. 취소 요청: 중단을 확인하지 못했거나, 이미 끝났다는데 결과를
-- 모르는 시도. 이미 반영: 승인을 써서 실행한 외부 변경이며 중지로 되돌리지 않는다. 반영됐는지는 시도의 state로 구분한다(succeeded가
-- 아니면 결과 미확인).
-- 목록은 결정할 수 있는 브라우저에만 주고 Mac에는 중지 시각만 알린다.
-- shortcut: 이미 반영된 변경은 중지하기 전 24시간 안의 것만 보인다. 더 오래된 것이 필요하면 화면에서 기간을 고르게 한다.
create function public.stop_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_stopped_at timestamptz := (select e.stopped_at from private.emergency_stops e where e.user_id = auth.uid());
begin
  if private.current_device_id() is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  elsif private.current_device_id('browser') is null then
    return jsonb_build_object('stoppedAt', private.utc(v_stopped_at));
  end if;
  return jsonb_build_object(
    'stoppedAt', private.utc(v_stopped_at),
    'blocked', (
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('runId', r.id, 'state', r.state, 'code', r.code,
        'approvalId', a.id, 'action', a.action, 'expiresAt', private.utc(a.expires_at))) order by r.created_at), '[]')
      from public.runs r
      left join public.approvals a on a.run_id = r.id and a.state in ('pending', 'granted') and a.expires_at > clock_timestamp()
      where r.user_id = auth.uid() and (r.state in ('queued', 'waiting', 'claimed') or a.id is not null)
    ),
    'cancelRequested', (
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('runId', r.id, 'state', r.state, 'code', r.code)) order by r.created_at), '[]')
      from public.runs r where r.user_id = auth.uid() and (r.state = 'cancel_pending' or r.state = 'reconciling'
        and exists (select 1 from public.run_events e where e.run_id = r.id and e.state = 'cancel_pending'))
    ),
    'applied', (
      select coalesce(jsonb_agg(jsonb_build_object('runId', r.id, 'state', r.state, 'approvalId', a.id, 'action', a.action,
        'consumedAt', private.utc(a.consumed_at)) order by a.consumed_at), '[]')
      from public.approvals a join public.runs r on r.id = a.run_id
      where r.user_id = auth.uid() and a.state = 'consumed' and a.action <> 'extra_cost'
        and a.consumed_at > coalesce(v_stopped_at, clock_timestamp()) - interval '24 hours'
    )
  );
end
$$;
grant execute on function public.stop_status() to authenticated;

-- 새 접수, 선점과 호출 허용을 막고 실행 중인 시도에 취소를 요청한다. 멈추는 쪽은 안전하므로 등록된 기기면 Mac도 할 수 있다.
create function public.emergency_stop() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_run_id uuid;
begin
  perform private.lock_user();
  if private.current_device_id() is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  insert into private.emergency_stops (user_id) values (auth.uid()) on conflict do nothing;
  for v_run_id in select r.id from public.runs r where r.user_id = auth.uid() and r.state in ('dispatching', 'running', 'reconciling') loop
    perform private.record_event(v_run_id, 'cancel_pending', 'STOP_ACTIVE');
  end loop;
  perform private.audit_user('emergency_stop', auth.uid(), 'OK');
  perform private.notify_devices(auth.uid(), 'tasks_changed');
  return public.stop_status();
end
$$;
grant execute on function public.emergency_stop() to authenticated;

-- 중지는 브라우저에서만 푼다. Mac의 재연결이나 Mac에 있는 에이전트가 풀지 못한다. 취소를 요청한 시도는 되살아나지 않는다.
create function public.release_stop() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  delete from private.emergency_stops e where e.user_id = auth.uid();
  if found then
    perform private.audit_user('release_stop', auth.uid(), 'OK');
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
end
$$;
grant execute on function public.release_stop() to authenticated;
