-- B02 기기·프로젝트 권한.
--
-- 허용 조건은 private.is_live()와 private.current_device_id()에 있다. 소유자의 다중 인증(aal2) 세션이고, 그 세션이
-- auth.sessions에 aal2로 살아 있으며, 해제되지 않은 기기에 묶여 있어야 한다. JWT는 만료 전까지 서명이 유효하므로
-- 토큰만 믿지 않고 요청마다 DB와 대조한다.
--
-- Auth API는 이 파일로 막지 못한다. 다중 인증을 마친 세션이면 Mac을 포함해 누구나 인증 앱을 추가·삭제하고 전체
-- 로그아웃을 할 수 있다. 그래서 새 기기 등록은 private.trusted_factors에 있는 인증 앱으로 로그인한 세션만 받는다.
--
-- 서버에는 로컬 경로를 저장하지 않는다. 폴더는 임의 ID로만 가리키고 실제 경로는 Mac에 둔다.

-- 앞으로 만드는 테이블과 함수도 권한을 직접 주기 전에는 API에서 쓸 수 없다.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated, service_role;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated, service_role;
alter default privileges for role postgres revoke execute on functions from public;

create schema private;
grant usage on schema private to authenticated;

-- 사용자가 붙이는 이름. 경로를 적을 수 없게 빗금과 제어 문자를 막는다.
create domain public.label as text
  check (char_length(btrim(value)) between 1 and 60 and value !~ '[/\\[:cntrl:]]');

-- 테이블 --------------------------------------------------------------------

-- 기기 하나는 로그인 세션 하나다. 해제한 행을 지우지 않아 같은 세션을 다시 등록할 수 없다.
create table public.devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users on delete cascade,
  session_id uuid not null unique,
  kind text not null check (kind in ('browser', 'mac')),
  name public.label not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (id, user_id)
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name public.label not null,
  created_at timestamptz not null default now(),
  unique (id, user_id)
);

-- 공급자 계정의 참조. 로그인 정보는 Mac에만 둔다. 로그인 식별자와 연결 상태는 C01에서 더한다.
create table public.accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  device_id uuid not null,
  provider text not null check (provider in ('codex', 'claude')),
  alias public.label not null,
  created_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (device_id, user_id) references public.devices (id, user_id) on delete cascade
);

-- 폴더의 임의 ID. 어느 경로인지는 해당 Mac만 안다.
create table public.project_folders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid(),
  project_id uuid not null,
  device_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade,
  foreign key (device_id, user_id) references public.devices (id, user_id) on delete cascade
);

-- 프로젝트에서 계정이 쓸 수 있는 도구. 병합·배포·발송처럼 건별 승인이 필요한 동작은 여기서 허용할 수 없다.
create table public.project_accounts (
  user_id uuid not null default auth.uid(),
  project_id uuid not null,
  account_id uuid not null,
  tools text[] not null default '{}' check (tools <@ array['read', 'edit', 'test', 'handoff']),
  primary key (project_id, account_id),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade,
  foreign key (account_id, user_id) references public.accounts (id, user_id) on delete cascade
);

-- 진행 중인 Mac 등록. 코드와 교환 비밀값은 해시만 남긴다.
create table private.pairings (
  id uuid primary key default gen_random_uuid(),
  code_hash bytea not null unique,
  secret_hash bytea not null,
  runner_version text not null check (runner_version ~ '^[0-9A-Za-z.+-]{1,32}$'),
  expires_at timestamptz not null default now() + interval '10 minutes',
  approved_by uuid references public.devices on delete cascade,
  device_name public.label,
  check ((approved_by is null) = (device_name is null))
);

create table private.pairing_failures (
  user_id uuid not null references auth.users on delete cascade,
  failed_at timestamptz not null default now()
);

-- 새 기기를 등록할 수 있는 인증 앱. 사용자의 첫 등록에 쓴 것은 approved_by가 null이고 기기를 해제해도 남는다.
-- 나중에 더한 것은 승인한 브라우저를 해제하면 신뢰를 잃는다.
-- auth.mfa_factors를 참조하지 않는다. 인증 앱이 지워질 때 행도 사라지면, 모두 지우고 새로 넣은 인증 앱이 다시
-- '첫 인증 앱'이 된다. 소유자가 신뢰한 인증 앱을 모두 잃었을 때의 복구는 README에 있고 자동으로 풀지 않는다.
create table private.trusted_factors (
  factor_id uuid primary key,
  user_id uuid not null references auth.users on delete cascade,
  approved_by uuid references public.devices on delete cascade
);

alter table public.devices enable row level security;
alter table public.projects enable row level security;
alter table public.accounts enable row level security;
alter table public.project_folders enable row level security;
alter table public.project_accounts enable row level security;
alter table private.pairings enable row level security;
alter table private.pairing_failures enable row level security;
alter table private.trusted_factors enable row level security;

-- 허용 조건 -----------------------------------------------------------------

-- 해제되지 않았고 로그인 세션이 aal2로 살아 있는 기기인지 답한다. 로그아웃, 비밀번호 변경, 인증 앱 삭제가 바로 반영된다.
create function private.is_live(p_device_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.devices d
    join auth.sessions s on s.id = d.session_id and s.user_id = d.user_id
    where d.id = p_device_id and d.revoked_at is null and s.aal = 'aal2'
  )
$$;
grant execute on function private.is_live(uuid) to authenticated;

-- 요청한 세션에 묶인 기기. 조건을 하나라도 어기면 null이고, 정책은 null을 거부로 본다.
create function private.current_device_id(p_kind text default null) returns uuid
language sql stable security definer set search_path = '' as $$
  select d.id
  from public.devices d
  where d.session_id = (auth.jwt() ->> 'session_id')::uuid
    and d.user_id = auth.uid()
    and auth.jwt() ->> 'aal' = 'aal2'
    and private.is_live(d.id)
    and (p_kind is null or d.kind = p_kind)
$$;
grant execute on function private.current_device_id(text) to authenticated;

-- 등록된 기기는 조회할 수 있고 변경은 브라우저만 한다. 실행기가 있는 Mac은 아래 테이블을 바꿔 자기 권한을 넓힐 수 없다.
-- devices에는 변경 정책이 없다. 등록과 해제는 아래 함수로만 한다.
create policy "등록 기기 조회" on public.devices for select to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id()) is not null);

create policy "등록 기기 조회" on public.projects for select to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id()) is not null);
create policy "브라우저 변경" on public.projects for all to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id('browser')) is not null);

create policy "등록 기기 조회" on public.accounts for select to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id()) is not null);
create policy "브라우저 변경" on public.accounts for all to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id('browser')) is not null);

create policy "등록 기기 조회" on public.project_folders for select to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id()) is not null);
create policy "브라우저 변경" on public.project_folders for all to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id('browser')) is not null);

create policy "등록 기기 조회" on public.project_accounts for select to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id()) is not null);
create policy "브라우저 변경" on public.project_accounts for all to authenticated
  using (user_id = (select auth.uid()) and (select private.current_device_id('browser')) is not null);

-- 소유자와 연결 대상은 만든 뒤 바꿀 수 없다. 다른 계정이나 기기로 바꾸려면 새로 만든다.
grant select on public.devices to authenticated;

-- devices의 계산 열. 로그아웃하거나 세션이 끝난 기기를 목록에서 구분하는 표시용이다. 권한 판단은 이 값을 쓰지 않는다.
-- /rpc/live로 직접 부를 수도 있으므로 호출자가 볼 수 있는 기기만 답하고 나머지는 모두 false다.
create function public.live(d public.devices) returns boolean
language sql stable set search_path = '' as $$
  select exists (select 1 from public.devices o where o.id = d.id and private.is_live(o.id))
$$;
grant execute on function public.live(public.devices) to authenticated;
grant select, delete, insert (name), update (name) on public.projects to authenticated;
grant select, delete, insert (device_id, provider, alias), update (alias) on public.accounts to authenticated;
grant select, delete, insert (project_id, device_id) on public.project_folders to authenticated;
grant select, delete, insert (project_id, account_id, tools), update (tools) on public.project_accounts to authenticated;

-- 이 프로젝트에서 이 계정이 이 폴더에 이 도구를 써도 되는지 답한다. 호출자의 접근 정책을 그대로 따른다.
-- 계정이 있는 Mac이 해제됐거나 로그인이 끝났으면 거부한다.
create function public.project_allows(p_project_id uuid, p_account_id uuid, p_folder_id uuid, p_tool text)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.project_accounts pa
    join public.accounts a on a.id = pa.account_id
    join public.project_folders f on f.project_id = pa.project_id and f.device_id = a.device_id
    where private.is_live(a.device_id)
      and pa.project_id = p_project_id
      and pa.account_id = p_account_id
      and f.id = p_folder_id
      and p_tool = any (pa.tools)
  )
$$;
grant execute on function public.project_allows(uuid, uuid, uuid, text) to authenticated;

-- 기기 등록과 해제 ----------------------------------------------------------

-- 살아 있는 기기의 개인 채널에만 알린다. Realtime은 구독 권한을 연결 동안 캐시하므로, 해제하거나 로그아웃한 기기의
-- 열린 구독은 정책으로 바로 끊을 수 없다. 기기마다 채널을 나누고 서버가 보내지 않는 방법으로 막는다.
-- 새 실시간 알림도 사용자 공용 채널을 만들지 말고 이 함수를 거친다.
create function private.notify_devices(p_user_id uuid, p_event text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform realtime.send('{}'::jsonb, p_event, 'device:' || d.id, true)
    from public.devices d
    where d.user_id = p_user_id and private.is_live(d.id);
end
$$;

-- 한 사용자의 등록·승인·해제를 한 줄로 세운다. 권한은 반드시 이 잠금을 얻은 뒤에 확인한다.
create function private.lock_user() returns void
language sql security definer set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 0))
$$;

-- 본인의 인증 앱을 지금 신뢰하는지 답한다. 신뢰는 승인한 브라우저를 해제할 때 끝난다. 그 브라우저의 로그아웃은 상관없다.
-- SQL로 지운 인증 앱은 세션이 aal2로 남으므로 인증 앱이 아직 있는지도 본다.
create function private.factor_trusted(p_factor_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from private.trusted_factors t
    join auth.mfa_factors f on f.id = t.factor_id
    left join public.devices d on d.id = t.approved_by
    where t.factor_id = p_factor_id and t.user_id = auth.uid() and d.revoked_at is null
  )
$$;

-- 요청한 세션을 새 기기로 등록한다. 신뢰하는 인증 앱으로 다중 인증을 마친 살아 있는 세션이어야 하고, 한 세션은 한 번만
-- 등록된다. 부르는 쪽이 먼저 lock_user를 얻는다.
create function private.add_device(p_kind text, p_name public.label) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_session_id uuid := (auth.jwt() ->> 'session_id')::uuid;
  v_factor_id uuid;
  v_id uuid;
begin
  select s.factor_id into v_factor_id from auth.sessions s
    where s.id = v_session_id and s.user_id = auth.uid() and s.aal = 'aal2';
  if not found or auth.jwt() ->> 'aal' is distinct from 'aal2' then
    raise exception 'SESSION_NOT_ALLOWED' using errcode = '42501';
  end if;
  -- 신뢰 기록이 한 번도 없던 사용자의 첫 등록에서만 그 인증 앱을 자동으로 신뢰한다.
  insert into private.trusted_factors (factor_id, user_id)
    select f.id, f.user_id from auth.mfa_factors f
    where f.id = v_factor_id and f.user_id = auth.uid() and f.factor_type = 'totp' and f.status = 'verified'
      and not exists (select 1 from private.trusted_factors t where t.user_id = auth.uid());
  if not private.factor_trusted(v_factor_id) then
    raise exception 'FACTOR_NOT_TRUSTED' using errcode = '42501';
  end if;
  insert into public.devices (user_id, session_id, kind, name)
  values (auth.uid(), v_session_id, p_kind, p_name)
  on conflict (session_id) do nothing
  returning id into v_id;
  if v_id is null then
    raise exception 'SESSION_ALREADY_REGISTERED' using errcode = '42501';
  end if;
  perform private.notify_devices(auth.uid(), 'devices_changed');
  return v_id;
end
$$;

-- 등록 전 세션이 할 수 있는 동작은 이 함수와 claim_mac뿐이다.
create function public.register_browser(p_name public.label) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  return private.add_device('browser', p_name);
end
$$;
grant execute on function public.register_browser(public.label) to authenticated;

-- 등록된 브라우저가 예비 인증 앱을 신뢰 목록에 더한다. 지금 신뢰하는 것은 그대로 두어 승인한 기기가 바뀌지 않는다.
-- 승인한 기기가 해제돼 신뢰를 잃은 것만 이 브라우저의 승인으로 되살린다.
create function public.trust_factor(p_factor_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  if not exists (
    select 1 from auth.mfa_factors f
    where f.id = p_factor_id and f.user_id = auth.uid() and f.factor_type = 'totp' and f.status = 'verified'
  ) then
    raise exception 'FACTOR_NOT_FOUND';
  end if;
  if not private.factor_trusted(p_factor_id) then
    insert into private.trusted_factors (factor_id, user_id, approved_by)
    values (p_factor_id, auth.uid(), private.current_device_id('browser'))
    on conflict (factor_id) do update set approved_by = excluded.approved_by;
  end if;
end
$$;
grant execute on function public.trust_factor(uuid) to authenticated;

-- 지금 새 기기를 등록할 수 있는 인증 앱. 지워진 인증 앱은 빼고, 등록되지 않은 세션에는 빈 결과를 준다.
create function public.trusted_factors() returns setof uuid
language sql stable security definer set search_path = '' as $$
  select f.id
  from auth.mfa_factors f
  where f.user_id = auth.uid() and f.status = 'verified'
    and private.factor_trusted(f.id)
    and (select private.current_device_id()) is not null
$$;
grant execute on function public.trusted_factors() to authenticated;

-- 로그인하지 않은 Mac이 Edge Function을 거쳐 등록을 시작한다. 코드는 화면에 띄우고 비밀값은 Mac에만 둔다.
-- shortcut: 요청 수를 제한하지 않는다. 공개 주소가 되는 Edge Function에서 IP별로 제한한다.
create function public.start_pairing(p_runner_version text)
returns table (request_id uuid, code text, secret text, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  -- 헷갈리는 I, O, 0, 1을 뺀 32자. 256의 약수라 나머지 연산이 치우치지 않는다.
  c_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := extensions.gen_random_bytes(8);
  v_code text;
  v_secret text := encode(extensions.gen_random_bytes(32), 'hex');
begin
  delete from private.pairings p where p.expires_at <= now();
  select string_agg(substr(c_alphabet, get_byte(v_bytes, i) % 32 + 1, 1), '' order by i)
    into v_code from generate_series(0, 7) i;
  return query
    insert into private.pairings as p (code_hash, secret_hash, runner_version)
    values (sha256(convert_to(v_code, 'UTF8')), sha256(convert_to(v_secret, 'UTF8')), p_runner_version)
    returning p.id, substr(v_code, 1, 4) || '-' || substr(v_code, 5), v_secret, p.expires_at;
end
$$;
grant execute on function public.start_pairing(text) to service_role;

-- 승인을 기다리는 코드를 찾는다. 틀린 횟수를 남겨야 하므로 틀린 코드는 예외가 아니라 null로 답한다.
create function private.find_pairing(p_code text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  perform private.lock_user();
  if private.current_device_id('browser') is null then
    raise exception 'DEVICE_NOT_ALLOWED' using errcode = '42501';
  end if;
  delete from private.pairing_failures f
    where f.user_id = auth.uid() and f.failed_at <= now() - interval '10 minutes';
  if (select count(*) from private.pairing_failures f where f.user_id = auth.uid()) >= 5 then
    raise exception 'TOO_MANY_ATTEMPTS';
  end if;
  select p.id into v_id from private.pairings p
    where p.code_hash = sha256(convert_to(upper(regexp_replace(p_code, '[\s-]', '', 'g')), 'UTF8'))
      and p.expires_at > now() and p.approved_by is null;
  if v_id is null then
    insert into private.pairing_failures (user_id) values (auth.uid());
  end if;
  return v_id;
end
$$;

-- 승인하기 전에 어떤 Mac인지 보여 준다. 코드가 틀리거나 만료·사용됐으면 found가 false다.
-- 항상 값 하나를 돌려준다. 행을 돌려주는 함수는 클라이언트가 단일 객체나 max-affected를 요구해 트랜잭션을 되돌릴 수
-- 있어 틀린 횟수가 남지 않는다. 횟수를 세는 함수는 모두 스칼라로 만든다.
-- shortcut: 결과에 거는 필터가 실행 오류를 내면 스칼라도 되돌려진다. 코드가 32^8가지이고 10분 뒤 만료되며 맞혀도 같은
-- 사용자의 로그인이 있어야 등록되므로 받아들인다. 코드를 줄이거나 코드만으로 권한을 주게 되면 횟수를 따로 남긴다.
create function public.check_pairing(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := private.find_pairing(p_code);
begin
  return coalesce(
    (select jsonb_build_object('found', true, 'runner_version', p.runner_version, 'expires_at', p.expires_at)
      from private.pairings p where p.id = v_id),
    jsonb_build_object('found', false)
  );
end
$$;
grant execute on function public.check_pairing(text) to authenticated;

-- 등록된 브라우저가 코드를 승인한다. 코드는 여기서 소진된다.
create function public.approve_pairing(p_code text, p_name public.label) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid := private.find_pairing(p_code);
begin
  update private.pairings p
    set approved_by = private.current_device_id('browser'), device_name = p_name
    where p.id = v_id and p.approved_by is null;
  return found;
end
$$;
grant execute on function public.approve_pairing(text, public.label) to authenticated;

-- 승인된 Mac이 비밀값을 내고 자기 세션을 등록한다. 토큰은 발급하지 않는다. Mac도 승인한 사용자로
-- 로그인해 다중 인증을 마쳐야 하므로 코드나 비밀값만으로는 아무것도 얻지 못한다.
create function public.claim_mac(p_request_id uuid, p_secret text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_pairing private.pairings;
begin
  perform private.lock_user();
  select p.* into v_pairing from private.pairings p
    where p.id = p_request_id and p.expires_at > now()
      and p.secret_hash = sha256(convert_to(p_secret, 'UTF8'));
  if not found then
    raise exception 'PAIRING_INVALID';
  end if;
  if v_pairing.approved_by is null then
    raise exception 'PAIRING_PENDING';
  end if;
  -- 승인한 뒤 해제됐거나 로그인이 끝난 기기의 승인은 인정하지 않는다.
  if not private.is_live(v_pairing.approved_by) or not exists (
    select 1 from public.devices d where d.id = v_pairing.approved_by and d.user_id = auth.uid()
  ) then
    raise exception 'PAIRING_INVALID';
  end if;
  delete from private.pairings p where p.id = v_pairing.id;
  return private.add_device('mac', v_pairing.device_name);
end
$$;
grant execute on function public.claim_mac(uuid, text) to authenticated;

-- 브라우저는 모든 기기를, Mac은 자기 자신만 해제한다.
create function public.revoke_device(p_device_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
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
grant execute on function public.revoke_device(uuid) to authenticated;

-- Realtime과 Storage ---------------------------------------------------------

-- 자기 기기의 비공개 채널만 구독한다. insert 정책이 없어 클라이언트는 보낼 수 없다.
create policy "자기 기기 채널 구독" on realtime.messages for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) = 'device:' || (select private.current_device_id())
  );

-- Storage는 버킷과 storage.objects 정책을 만들지 않는다. 정책이 없으면 사용자의 조회와 업로드가 모두 거부된다.
