-- B02 Mac 등록 시작의 요청 수 제한.
--
-- start_pairing은 로그인 없이 부르는 Edge Function(supabase/functions/start-pairing)을 거친다. 함수는 재시작되고
-- 여러 개가 동시에 돌 수 있어 횟수를 DB에서 센다. IP 원문은 받지 않는다. 함수가 서버 관리자 키로 만든
-- HMAC만 받으므로 DB만 봐서는 IP를 되찾을 수 없다.

create table private.pairing_requests (
  client_hash text not null check (client_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz not null default now()
);
alter table private.pairing_requests enable row level security;

-- 최근 10분에 한 곳에서 10번, 전체 1,000번까지 허용한다. 거부한 요청은 남기지 않아 행이 1,000개를 넘지 않는다.
-- shortcut: 많은 IP로 전체 상한을 채우면 최대 10분씩 새 Mac 등록이 막힌다. 실제로 겪으면 CAPTCHA 등을 더한다.
create function public.limit_pairing(p_client_hash text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  -- 동시에 온 요청이 같은 횟수를 보고 함께 통과하지 못하도록 한 줄로 세운다.
  perform pg_advisory_xact_lock(hashtextextended('pairing_requests', 0));
  delete from private.pairing_requests r where r.requested_at <= now() - interval '10 minutes';
  if (select count(*) >= 1000 or count(*) filter (where r.client_hash = p_client_hash) >= 10
      from private.pairing_requests r)
  then
    return false;
  end if;
  insert into private.pairing_requests (client_hash) values (p_client_hash);
  return true;
end
$$;
grant execute on function public.limit_pairing(text) to service_role;

-- 다음 요청이 오지 않아도 지운다. 기록은 길어야 1시간 10분쯤 남는다.
-- shortcut: cron.job_run_details에 하루 24행이 쌓인다. 예약 작업이 늘면 오래된 실행 기록도 지운다.
create extension if not exists pg_cron;
select cron.schedule(
  'pairing-requests-cleanup',
  '0 * * * *',
  $$delete from private.pairing_requests where requested_at <= now() - interval '10 minutes'$$
);
