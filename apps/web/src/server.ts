import { createClient, isAuthRetryableFetchError, isAuthSessionMissingError } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL ?? '';
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY ?? '';

/** 빠졌거나 형식이 다른 환경 변수. 하나라도 있으면 서버를 부르지 않고 화면에 이름을 알린다. */
export const badEnv = [
  ...(/^https?:/.test(url) && URL.canParse(url) ? [] : ['VITE_SUPABASE_URL']),
  // 관리자 키를 잘못 넣은 경우도 여기서 걸린다.
  ...(key.startsWith('sb_publishable_') ? [] : ['VITE_SUPABASE_PUBLISHABLE_KEY']),
];

const SESSION_KEY = 'iaser.auth';
const SETUP_KEY = 'iaser.setup';

function stored(name: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(name) ?? 'null');
  } catch {
    return null;
  }
}

/**
 * 토큰의 만료 시각을 이 기기의 시계로 다시 적어 저장한다. 서버의 시각 그대로면 시계가 빠른 기기는 요청마다 토큰을 갱신하고,
 * 느린 기기는 만료된 토큰을 계속 쓴다.
 */
const storage = {
  // 깨진 값은 저장된 것이 없는 것으로 본다. 그대로 두면 로그인을 저장할 때마다 실패한다.
  getItem: (name: string) => (stored(name) ? localStorage.getItem(name) : null),
  removeItem: (name: string) => localStorage.removeItem(name),
  setItem(name: string, value: string) {
    const saved = JSON.parse(value) as { access_token?: string; expires_in?: number; expires_at?: number };
    const known = stored(name) as typeof saved | null;
    // 같은 토큰을 다시 저장할 때 만료를 늦추지 않는다.
    if (saved.access_token && saved.access_token === known?.access_token) saved.expires_at = known.expires_at;
    else if (saved.expires_in) saved.expires_at = Math.floor(Date.now() / 1000) + saved.expires_in;
    localStorage.setItem(name, JSON.stringify(saved));
  },
};

const client = badEnv.length > 0
  ? (null as never)
  : createClient(url, key, {
      // 토큰을 주소로 받는 로그인은 쓰지 않는다.
      auth: { storage, storageKey: SESSION_KEY, detectSessionInUrl: false },
      global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(15_000) }) },
    });

/**
 * 서버가 알려 준 실패. code는 Auth 오류 코드나 DB 함수의 예외 이름이고, 다음 셋은 여기서 정한다.
 * OFFLINE은 서버의 답을 받지 못한 경우, SESSION은 서버가 이 로그인을 받지 않아 단계를 다시 판단해야 하는 경우,
 * OTHER_TAB은 다른 탭이 인증 앱 작업을 끝내지 않는 경우다.
 */
export class Fault extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}
export const faultCode = (error: unknown) => (error instanceof Fault ? error.code : 'UNKNOWN');

interface Reply<T> {
  data: T;
  error: { message: string; code?: string; status?: number } | null;
  status?: number;
}

function unwrap<T>({ data, error, status }: Reply<T>): T {
  if (!error) return data;
  const http = error.status ?? status ?? 400;
  if (isAuthRetryableFetchError(error) || http === 0 || http >= 500) throw new Fault('OFFLINE');
  if (
    isAuthSessionMissingError(error) || http === 401 || http === 403 ||
    /^(refresh_token_|session_)/.test(error.code ?? '')
  ) throw new Fault('SESSION');
  throw new Fault(/^[A-Z_]+$/.test(error.message) ? error.message : (error.code ?? 'UNKNOWN'));
}

export interface Device {
  id: string;
  session_id: string;
  kind: 'browser' | 'mac';
  name: string;
  created_at: string;
  revoked_at: string | null;
  /** 로그인 세션이 살아 있는지. 해제하지 않았어도 로그아웃하거나 만료되면 false다. */
  live: boolean;
}

export type Step =
  | { name: 'checking' }
  | { name: 'login'; notice?: 'ended' | 'refused' }
  | { name: 'enroll'; spare: boolean; factorId: string; qr: string; secret: string; renewed: boolean }
  | { name: 'code'; factorIds: string[]; untrusted: boolean }
  | { name: 'offer'; first: boolean; untrusted: { id: string; at: string }[] }
  | { name: 'mac'; devices: Device[] }
  | { name: 'devices'; devices: Device[] };

/** 서버가 받은 이 브라우저의 로그인 세션. 기기 목록에서 자신을 찾는 데만 쓴다. */
let sessionId = '';
/** 로그인한 적이 있는지. 저장된 세션이 사라졌을 때 처음 방문과 만료를 구분한다. */
let hadSession = localStorage.getItem(SESSION_KEY) !== null;

/**
 * 처음 연결을 마쳤는지 이 브라우저에 남기는 표시용 기록. Mac 등록을 미룬 것도 마친 것으로 본다. 권한 판단에는 쓰지 않는다.
 * shortcut: 계정별로 나누지 않는다. 한 브라우저를 여러 사람이 쓰게 되면 키에 사용자 ID를 붙인다.
 */
export const setup = () => localStorage.getItem(SETUP_KEY);
export const endSetup = () => localStorage.setItem(SETUP_KEY, 'done');

/** 다른 탭이 로그아웃하고 다시 로그인하면 sessionId가 옛 것일 수 있어 살아 있는지도 본다. */
export const isSelf = (device: Device) => device.session_id === sessionId && device.live;
export const active = (devices: Device[], kind: Device['kind']) =>
  devices.filter((device) => device.kind === kind && !device.revoked_at);

/** 벽에 보이는 가린 이메일. 표시용이다. */
let email = '';
export const account = () => email;
const maskEmail = (email = '') => email.replace(/^(.).*@/, '$1•••@');

function browserName(): string {
  const find = (names: string[]) => names.find((name) => navigator.userAgent.includes(name));
  const os = find(['iPhone', 'iPad', 'Android', 'Windows', 'Mac', 'Linux']) ?? '이름 모를 기기';
  if ('isTauri' in window) return `${os}의 iaser 앱`;
  return `${os}의 ${(find(['Edg', 'Firefox', 'Chrome', 'Safari']) ?? '브라우저').replace('Edg', 'Edge')}`;
}

/** 지금 해야 할 단계를 정한다. 로그인, 인증 앱, 기기 등록은 서버의 답만으로 정하고 Mac 등록 안내만 이 브라우저의 기록도 본다. */
export async function nextStep(justVerified = false): Promise<Step> {
  // 세션의 주인을 알기 전에 실패하면 앞 계정의 이메일이 남아 보인다. 다른 탭이 계정을 바꿨을 수도 있다.
  email = '';
  // 끊긴 채로 토큰을 갱신하면 라이브러리가 30초 가까이 다시 시도한다.
  if (!navigator.onLine && localStorage.getItem(SESSION_KEY)) throw new Fault('OFFLINE');
  const { data, error } = await client.auth.getSession();
  if (error && isAuthRetryableFetchError(error)) throw new Fault('OFFLINE');
  if (!data.session) {
    const notice = hadSession ? 'ended' : undefined;
    hadSession = false;
    return { name: 'login', notice };
  }
  hadSession = true;
  email = maskEmail(data.session.user.email);

  try {
    const { totp } = unwrap(await client.auth.mfa.listFactors())!;
    const { claims } = await getClaims();
    sessionId = claims.session_id;
    if (totp.length === 0) return await startEnroll(false);
    const factors = totp.toSorted((a, b) => a.created_at.localeCompare(b.created_at));
    const code = (untrusted: boolean): Step =>
      ({ name: 'code', factorIds: factors.map((factor) => factor.id), untrusted });
    if (claims.aal !== 'aal2') return code(false);

    // 예비 인증 앱을 확인하면 세션의 인증 앱이 바뀌어 등록이 거부된다. 그래서 권유보다 등록이 먼저다.
    const devices = await register();
    if (!devices) return code(true);
    const first = setup() !== 'done' && !devices.some((device) => device.kind === 'mac');
    localStorage.setItem(SETUP_KEY, first ? 'started' : 'done');
    if (justVerified) {
      const trusted: string[] = unwrap(await client.rpc('trusted_factors'));
      const untrusted = factors.filter(({ id }) => !trusted.includes(id)).map(({ id, created_at }) => ({ id, at: created_at }));
      if (untrusted.length > 0 || factors.length === 1) return { name: 'offer', first, untrusted };
    }
    return first ? { name: 'mac', devices } : { name: 'devices', devices };
  } catch (error) {
    if (faultCode(error) !== 'SESSION') throw error;
    await leave();
    return { name: 'login', notice: 'refused' };
  }
}

/** 만료는 서버가 판단한다. 시계가 빠른 기기에서 방금 받은 토큰을 버리지 않도록 여기서는 서명만 확인한다. */
async function getClaims() {
  return unwrap(await client.auth.getClaims(undefined, { allowExpired: true }))!;
}

/**
 * 인증 앱 정리와 확인을 탭끼리 한 줄로 세운다. 겹치면 다른 탭이 방금 확인한 앱을 미확인으로 알고 지운다.
 * 멈춘 탭을 끝없이 기다리지 않도록 차례는 30초까지만 기다린다. 시작한 일은 끊지 않는다.
 */
async function oneTab<T>(work: () => Promise<T>): Promise<T> {
  if (!('locks' in navigator)) return work();
  let started = false;
  try {
    return await navigator.locks.request('iaser.factors', { signal: AbortSignal.timeout(30_000) }, () => {
      started = true;
      return work();
    });
  } catch (error) {
    throw started ? error : new Fault('OTHER_TAB');
  }
}

/** 새 인증 앱의 QR 코드와 설정 키를 받는다. 그사이 다른 탭이 첫 인증 앱을 확인했으면 단계를 다시 정한다. */
export const startEnroll = async (spare: boolean): Promise<Step> => (await oneTab(() => enroll(spare))) ?? nextStep();

/** 확인하지 않고 남은 등록은 이름이 겹쳐 새 등록을 막으므로 먼저 지운다. */
async function enroll(spare: boolean): Promise<Step | undefined> {
  const { all, totp } = unwrap(await client.auth.mfa.listFactors())!;
  if (!spare && totp.length > 0) return undefined;
  await getClaims();
  const unfinished = all.filter((factor) => factor.status !== 'verified');
  for (const { id } of unfinished) {
    const removed = await client.auth.mfa.unenroll({ factorId: id });
    if (removed.error?.code !== 'mfa_factor_not_found') unwrap(removed);
  }
  // 두 개까지만 권하므로 이름도 둘이면 된다.
  const friendlyName = ['첫 인증 앱', '예비 인증 앱'].find((name) => totp.every((factor) => factor.friendly_name !== name));
  const made = unwrap(await client.auth.mfa.enroll({ factorType: 'totp', friendlyName, issuer: 'iaser' }))!;
  return {
    name: 'enroll', spare, renewed: unfinished.length > 0,
    factorId: made.id,
    // 화면 크기로 늘릴 때 모듈 사이에 틈이 비치지 않게 한다.
    qr: made.totp.qr_code.replace('<svg ', '<svg shape-rendering="crispEdges" '), secret: made.totp.secret,
  };
}

/** 이 세션이 기기 목록에 없으면 등록한다. 해제된 세션은 서버가 다시 등록해 주지 않는다. 신뢰하지 않는 인증 앱으로 로그인했으면 undefined다. */
async function register(): Promise<Device[] | undefined> {
  let devices = await fetchDevices();
  if (devices.some(isSelf)) return devices;
  const registered = await client.rpc('register_browser', { p_name: browserName() });
  devices = await fetchDevices();
  // 다른 탭이 먼저 등록했으면 오류여도 목록에 있다.
  if (devices.some(isSelf)) return devices;
  if (registered.error?.message === 'FACTOR_NOT_TRUSTED') return undefined;
  unwrap(registered);
  throw new Fault('SESSION');
}

const fetchDevices = async (): Promise<Device[]> =>
  unwrap(
    await client.from('devices').select('id, session_id, kind, name, created_at, revoked_at, live').order('created_at').retry(false),
  ) as Device[];

/** 해제된 기기에는 서버가 오류 대신 빈 목록을 준다. 자기 자신이 없으면 로그인을 다시 판단한다. */
export async function listDevices(): Promise<Device[]> {
  const devices = await fetchDevices();
  if (!devices.some(isSelf)) throw new Fault('SESSION');
  return devices;
}

export async function signIn(email: string, password: string): Promise<void> {
  const { error } = await client.auth.signInWithPassword({ email, password });
  unwrap({ data: null, error });
}

export async function verifyCode(factorId: string, code: string): Promise<void> {
  unwrap(await oneTab(() => client.auth.mfa.challengeAndVerify({ factorId, code })));
}

/** 예비 인증 앱으로도 새 기기를 등록할 수 있게 한다. 등록된 브라우저만 부를 수 있다. */
export async function trustFactor(id: string): Promise<void> {
  unwrap(await client.rpc('trust_factor', { p_factor_id: id }));
}

/** 이 브라우저의 토큰을 지운다. 서버에 닿지 못해도 지운다. */
export async function leave(): Promise<void> {
  hadSession = false;
  await client.auth.signOut({ scope: 'local' });
}

/** Mac이 스스로 적은 값이라 어느 Mac인지 증명하지 못한다. */
interface Pairing { runner_version: string; expires_at: string }

/** 승인을 기다리는 Mac. 코드가 틀리거나 만료·사용됐으면 undefined다. */
export async function checkPairing(code: string): Promise<Pairing | undefined> {
  const pairing: Pairing & { found: boolean } = unwrap(await client.rpc('check_pairing', { p_code: code }));
  return pairing.found ? pairing : undefined;
}

export async function approvePairing(code: string, name: string): Promise<boolean> {
  return unwrap(await client.rpc('approve_pairing', { p_code: code, p_name: name }));
}

export async function revokeDevice(id: string): Promise<void> {
  const revoked = await client.rpc('revoke_device', { p_device_id: id });
  // 다른 기기가 먼저 해제했으면 이미 원하는 상태다.
  if (revoked.error?.message !== 'DEVICE_NOT_FOUND') unwrap(revoked);
}
