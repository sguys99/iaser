-- C01 계정 연결 상태, 일시 정지와 해제.
--
-- 서버는 로그인 정보를 모른다. 계정이 속한 Mac이 공식 클라이언트로 확인한 상태와 가린 로그인 식별자만 받는다. 이 상태는 새 실행을
-- 미리 막고 화면에 보이기 위한 것이다. 실제 로그인 주체는 Mac이 호출 직전에 다시 대조한다(apps/runner의 openAccount).
--
-- '이미 있는 함수 고치기'의 함수는 앞선 마이그레이션의 정의에 필요한 줄만 더한 것이다.

-- packages/contract의 ACCOUNT_STATUSES와 같아야 한다.
-- 확인 전, 연결됨, 로그인 필요, 고정한 주체와 다름, 구독 로그인이 아님(API 키 등), 확인하지 못함.
create domain public.account_status as text
  check (value in ('unchecked', 'connected', 'signed_out', 'mismatch', 'not_subscription', 'unconfirmed'));
-- 첫 글자와 도메인만 남긴 로그인 식별자. 가리지 않은 주소는 받지 않는다.
create domain public.masked_login as text check (value ~ '^[^@[:space:][:cntrl:]/\\]•••@[0-9A-Za-z.-]{1,100}$');

alter table public.accounts
  add column login_hint public.masked_login,
  add column status public.account_status not null default 'unchecked',
  add column checked_at timestamptz,
  add column paused_at timestamptz,
  add column released_at timestamptz;

-- 계정은 지우지 않고 해제한다. 기록이 모두 지워진 뒤 expire_records가 행을 지운다.
revoke delete on public.accounts from authenticated;

-- 새 실행을 막는 까닭. 막지 않으면 null이다. 해제한 계정은 project_allows가 권한 없음으로 거부한다.
create function private.account_block(p_account_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when a.paused_at is not null then 'ACCOUNT_PAUSED'
    when a.status = 'signed_out' then 'AUTH_EXPIRED'
    when a.status <> 'connected' then 'ACCOUNT_MISMATCH'
  end
  from public.accounts a where a.id = p_account_id
$$;

create function private.run_block(p_run public.runs) returns text
language sql stable security definer set search_path = '' as $$
  select private.account_block(i.account_id)
  from public.step_inputs i where i.step_id = (p_run).step_id and i.input_version = (p_run).input_version
$$;

-- 이미 있는 함수 고치기 ------------------------------------------------------

-- 더한 것: 해제한 계정 거부.
create or replace function public.project_allows(p_project_id uuid, p_account_id uuid, p_folder_id uuid, p_tool text)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.project_accounts pa
    join public.accounts a on a.id = pa.account_id
    join public.project_folders f on f.project_id = pa.project_id and f.device_id = a.device_id
    where private.is_live(a.device_id)
      and a.released_at is null
      and pa.project_id = p_project_id
      and pa.account_id = p_account_id
      and f.id = p_folder_id
      and p_tool = any (pa.tools)
  )
$$;

-- 더한 것: 정지했거나 연결을 확인하지 못한 계정에는 새 지시와 새 버전을 받지 않는다. 재전송에는 기존 시도를 알린다.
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

-- 더한 것: 정지했거나 연결을 확인하지 못한 계정의 입력은 주지 않는다.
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

-- 더한 것: 정지했거나 연결을 확인하지 못한 계정의 단계는 주지 않는다.
create or replace function public.next_steps() returns setof uuid
language sql security definer set search_path = '' as $$
  with picked as materialized (
    select q.msg_id, r.step_id
      from pgmq.q_steps q
      join public.runs r on r.step_id = (q.message ->> 'stepId')::uuid and r.state = 'queued'
      join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.device_id = (select private.current_device_id('mac')) and q.vt <= clock_timestamp()
        and not (select private.stopped())
        and private.account_block(i.account_id) is null
      order by q.msg_id
      for update of q skip locked
  )
  update pgmq.q_steps q
    set vt = clock_timestamp() + interval '30 seconds', read_ct = q.read_ct + 1
    from picked where q.msg_id = picked.msg_id
    returning picked.step_id
$$;

-- 더한 것: 정지했거나 연결을 확인하지 못한 계정은 선점을 거부한다. 시도는 끝내지 않아 풀리면 이어진다.
create or replace function private.accept_claim(p private.claim_request, p_run public.runs, p_replay boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_block text := private.run_block(p_run);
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
  elsif v_block is not null then
    return private.rejection(p.id, v_block, p_run);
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

-- 더한 것: 정지했거나 연결을 확인하지 못한 계정은 호출을 거부한다. 선점은 기한이 지나 대기로 돌아간다.
create or replace function private.accept_dispatch(p private.dispatch_request, p_run public.runs) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_cost text;
  v_block text := private.run_block(p_run);
begin
  if p_run.state <> 'claimed' or p.epoch <> p_run.epoch then
    return private.rejection(p.id, private.refusal_code(p_run), p_run);
  elsif private.stopped() then
    return private.rejection(p.id, 'STOP_ACTIVE', p_run);
  elsif not private.run_allowed(p_run) then
    perform private.record_event(p_run.id, 'failed', 'ACCESS_DENIED');
    return private.run_response(p.id, p_run.id);
  elsif v_block is not null then
    return private.rejection(p.id, v_block, p_run);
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

-- 더한 것: 기록이 모두 지워진 해제 계정을 지운다. 프로젝트가 없는 사용자도 본다.
create or replace function private.expire_records(p_now timestamptz default now()) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_user_id uuid;
begin
  for v_user_id in
    select p.user_id from public.projects p union select a.user_id from public.accounts a where a.released_at is not null order by 1
  loop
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
    delete from public.accounts a
      where a.user_id = v_user_id and a.released_at is not null
        and not exists (select 1 from public.step_inputs i where i.account_id = a.id);
  end loop;
  delete from private.audit_log a where a.project_id is null and a.created_at <= p_now - interval '90 days';
  delete from private.deleted_steps d where d.deadline <= p_now;
end
$$;

-- 권한 철회 ------------------------------------------------------------------

-- 계정 권한과 폴더를 거두는 변경을 다른 요청과 한 줄로 세운다. 기다리는 동안 이 브라우저가 해제됐을 수 있어 다시 확인한다.
-- 행을 잠그기 전에 사용자 잠금을 얻어야 접수·만료와 교착하지 않으므로 문장 단위의 before다. 프로젝트 삭제는 권한 행도 함께
-- 지우므로 같은 순서를 지킨다. 관리자 SQL(auth.uid()가 없음)은 지나간다.
create function private.lock_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null then
    perform private.lock_user();
    if private.current_device_id('browser') is null then
      raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
    end if;
  end if;
  return null;
end
$$;
create trigger lock_change before update or delete on public.project_accounts for each statement execute function private.lock_change();
create trigger lock_change before delete on public.project_folders for each statement execute function private.lock_change();
create trigger lock_change before delete on public.projects for each statement execute function private.lock_change();

-- 권한이 없어진 진행 중 시도에 취소를 요청한다. 아직 호출하지 않은 시도는 선점·호출 시점에 권한 없음으로 끝난다.
-- 남은 권한 행과 폴더로만 판정한다. run_allowed는 로그아웃한 Mac도 거부하므로, 쓰면 권한을 거두지 않은 실행까지 취소한다.
create function private.cancel_revoked() returns trigger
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
            where pa.project_id = r.project_id and pa.account_id = i.account_id and f.device_id = i.device_id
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
create trigger cancel_revoked after update or delete on public.project_accounts for each row execute function private.cancel_revoked();
create trigger cancel_revoked after delete on public.project_folders for each row execute function private.cancel_revoked();

-- 연결 상태, 정지와 해제 -------------------------------------------------------

-- 계정이 속한 Mac만 부른다. 정지와 해제는 풀지 못한다. 주체가 다르면 p_login을 비워 처음 연결한 식별자를 남긴다.
create function public.report_account(p_account_id uuid, p_status public.account_status, p_login public.masked_login default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_device_id uuid;
  v_old public.accounts;
begin
  perform private.lock_user();
  v_device_id := private.current_device_id('mac');
  if v_device_id is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  elsif p_status is null or p_status = 'unchecked' then
    raise exception 'STATUS_INVALID';
  elsif private.has_secret(p_login) then
    -- 도메인 자리에 적은 비밀값. 형식 검사는 API 역할로 돌아 has_secret을 부를 수 없으므로 여기서 본다.
    raise exception 'LOGIN_INVALID';
  end if;
  select a.* into v_old from public.accounts a
    where a.id = p_account_id and a.user_id = auth.uid() and a.device_id = v_device_id and a.released_at is null
    for update;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND';
  end if;
  update public.accounts a
    set status = p_status, login_hint = coalesce(p_login, a.login_hint), checked_at = clock_timestamp()
    where a.id = p_account_id;
  -- 같은 상태를 다시 확인한 것은 시각만 바꾼다.
  if v_old.status <> p_status then
    perform private.audit_user('report_account', p_account_id, upper(p_status));
    perform private.notify_devices(auth.uid(), 'accounts_changed');
  end if;
end
$$;

-- 일시 정지와 재개. 새 실행만 막고 진행 중인 실행은 끝낸다.
create function public.pause_account(p_account_id uuid, p_paused boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  update public.accounts a set paused_at = case when p_paused is not false then coalesce(a.paused_at, now()) end
    where a.id = p_account_id and a.user_id = auth.uid() and a.released_at is null;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND';
  end if;
  perform private.audit_user(case when p_paused is not false then 'pause_account' else 'resume_account' end, p_account_id, 'OK');
  perform private.notify_devices(auth.uid(), 'accounts_changed');
end
$$;

-- 연결 해제. 되돌릴 수 없고 다시 쓰려면 새 계정으로 등록한다. 별칭은 과거 기록에 남는다.
create function public.release_account(p_account_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_run record;
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  update public.accounts a set released_at = now()
    where a.id = p_account_id and a.user_id = auth.uid() and a.released_at is null;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND';
  end if;
  -- 호출 전이면 끝내고, 호출했을 수 있으면 취소를 요청해 확인 대상으로 남긴다.
  for v_run in
    select r.id, r.dispatched_at is null as before_call
      from public.runs r join public.step_inputs i on i.step_id = r.step_id and i.input_version = r.input_version
      where i.account_id = p_account_id and r.ended_at is null and r.state <> 'cancel_pending'
  loop
    perform private.record_event(v_run.id, case when v_run.before_call then 'failed' else 'cancel_pending' end, 'ACCESS_DENIED');
  end loop;
  if found then
    perform private.notify_devices(auth.uid(), 'tasks_changed');
  end if;
  perform private.audit_user('release_account', p_account_id, 'OK');
  perform private.notify_devices(auth.uid(), 'accounts_changed');
end
$$;

grant execute on function public.report_account(uuid, public.account_status, public.masked_login), public.pause_account(uuid, boolean),
  public.release_account(uuid) to authenticated;
