import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { BrowserContext, Request, Route } from '@playwright/test';

export const HOST = 'https://supabase.invalid';
export const EMAIL = 'user@example.com';
export const PASSWORD = 'correct-password';
/** 시험용 인증 앱이 보여 주는 코드. */
export const CODE = '246810';
export const SECRET = 'EXAMPLEKEYEXAMPLEKEYEXAMPLEKEYEX';
export const PAIRING = 'HV4K-9QTM';

const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/**
 * supabase/auth가 쓰는 goqrsvg와 같은 모양의 SVG: 모듈마다 3px 흑백 rect 하나, 둘레 4모듈은 칠하지 않은 여백, viewBox 없음.
 * 모듈 배치는 확정 시안의 QR 도형에서 읽는다.
 */
const QR = (() => {
  const path = /id="qr1"[^>]* d="([^"]+)"/.exec(readFileSync(new URL('../design/options/S01-enroll/C.html', import.meta.url), 'utf8'))![1]!;
  const black = new Set([...path.matchAll(/M(\d+) (\d+)h(\d+)/g)].flatMap(([, x, y, width]) =>
    Array.from({ length: +width! }, (_, i) => `${+x! + i},${y}`)));
  const rects = Array.from({ length: 41 * 41 }, (_, i) => [4 + (i % 41), 4 + Math.floor(i / 41)] as const).map(
    ([x, y]) => `<rect x="${x * 3}" y="${y * 3}" width="3" height="3" style="fill:${black.has(`${x},${y}`) ? 'black' : 'white'};stroke:none" />`,
  );
  return `<?xml version="1.0"?>\n<svg width="147" height="147"\n     xmlns="http://www.w3.org/2000/svg"\n     xmlns:xlink="http://www.w3.org/1999/xlink">\n${rects.join('\n')}\n</svg>\n`;
})();

interface Factor { id: string; friendly_name: string; factor_type: 'totp'; status: 'verified' | 'unverified'; created_at: string; updated_at: string }
interface Device { id: string; session_id: string; kind: 'browser' | 'mac'; name: string; created_at: string; revoked_at: string | null }

/**
 * 브라우저가 Supabase에 보내는 요청을 가로채는 가짜 서버.
 * 응답 형식은 supabase/auth와 PostgREST를, 권한과 예외 이름은 supabase/migrations의 함수를 따른다.
 * 실제 서버와 같다는 증거는 아니다. DB 권한은 CI의 supabase 시험이 따로 확인한다.
 */
export class FakeSupabase {
  /** 지금 로그인을 받는 계정. 바꾸면 다음 로그인부터 다른 사람이다. */
  email = EMAIL;
  factors: Factor[] = [];
  devices: Device[] = [];
  sessions = new Map<string, { aal: 'aal1' | 'aal2'; refresh: string; factor: string }>();
  requests: string[] = [];
  /** 해제하지 않았지만 로그인이 끝난 기기. */
  ended = new Set<string>();
  /** 끊김: 모든 요청이 실패한다. */
  down = false;
  pairingLive = true;
  failures = 0;
  /** 새 기기를 등록할 수 있는 인증 앱. addedBy는 신뢰를 준 브라우저다. */
  trusted: { factor: string; addedBy: string | null }[] = [];
  /** trust_factor가 서버 오류로 실패한다. */
  trustFails = false;
  tokenSeconds = 3600;
  /** 기기 목록의 답이 이만큼 늦게 도착한다. 내용은 요청을 받은 때의 것이다. */
  listDelay = 0;
  /** 기기 목록에 답하지 않는다. */
  listSilent = false;
  /** 사용자 조회가 끊김이 아닌 오류로 실패한다. */
  userFails = false;
  /** approve_pairing을 처리하고 답을 잃는다. */
  approveLost = false;
  /** 인증 앱을 지우는 요청이 이 약속을 기다린 뒤 처리된다. */
  holdDelete?: Promise<void>;
  /** 확인을 마친 인증 앱을 화면이 지운 횟수. */
  verifiedDeleted = 0;
  private clock = Date.parse('2026-12-22T05:10:00Z');

  async attach(context: BrowserContext) {
    await context.route(`${HOST}/**`, (route) => this.handle(route));
    return this;
  }

  private now() {
    return new Date((this.clock += 1000)).toISOString();
  }
  addFactor(status: Factor['status'], friendly_name = '첫 인증 앱') {
    const at = this.now();
    const factor: Factor = { id: randomUUID(), friendly_name, factor_type: 'totp', status, created_at: at, updated_at: at };
    this.factors.push(factor);
    return factor;
  }
  /** 등록을 마친 인증 앱 두 개. */
  addTwoApps() {
    for (const name of ['첫 인증 앱', '예비 인증 앱']) this.trusted.push({ factor: this.addFactor('verified', name).id, addedBy: null });
  }
  addDevice(kind: Device['kind'], name: string, session_id: string = randomUUID()) {
    const device: Device = { id: randomUUID(), session_id, kind, name, created_at: this.now(), revoked_at: null };
    this.devices.push(device);
    return device;
  }
  /** 다른 기기에서 해제한 것과 같다. */
  revoke(device: Device) {
    device.revoked_at = this.now();
    this.sessions.delete(device.session_id);
    this.trusted = this.trusted.filter(({ addedBy }) => addedBy !== device.id);
  }

  private user() {
    return { id: '00000000-0000-4000-8000-000000000001', aud: 'authenticated', role: 'authenticated', email: this.email, app_metadata: {}, user_metadata: {}, factors: this.factors, created_at: '2026-12-01T00:00:00Z' };
  }
  private tokens(id: string) {
    const session = this.sessions.get(id)!;
    session.refresh = randomUUID();
    const iat = Math.floor(Date.now() / 1000);
    const exp = iat + this.tokenSeconds;
    const body = `${b64({ alg: 'ES256', typ: 'JWT', kid: 'e2e' })}.${b64({ iss: `${HOST}/auth/v1`, sub: this.user().id, aud: 'authenticated', role: 'authenticated', email: this.email, session_id: id, aal: session.aal, iat, exp })}`;
    const signature = sign('sha256', Buffer.from(body), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return { access_token: `${body}.${signature}`, token_type: 'bearer', expires_in: this.tokenSeconds, expires_at: exp, refresh_token: session.refresh, user: this.user() };
  }
  private caller(request: Request) {
    const payload = request.headers()['authorization']?.split('.')[1];
    const id = payload ? (JSON.parse(Buffer.from(payload, 'base64url').toString()) as { session_id: string }).session_id : '';
    return { id, session: this.sessions.get(id), device: this.devices.find((device) => device.session_id === id && !device.revoked_at) };
  }

  private async handle(route: Route) {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    this.requests.push(`${request.method()} ${request.url()}`);
    if (this.down) return route.abort('internetdisconnected');
    const headers = {
      'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization', 'access-control-allow-methods': '*',
      'access-control-expose-headers': 'x-supabase-api-version', 'x-supabase-api-version': '2024-01-01',
    };
    const reply = (status: number, json?: unknown) =>
      route.fulfill({ status, headers, ...(json === undefined ? {} : { json }) });
    if (request.method() === 'OPTIONS') return reply(204);
    const authError = (status: number, code: string) => reply(status, { code, message: code });
    const dbError = (status: number, code: string, message: string) => reply(status, { code, details: null, hint: null, message });
    const body = (request.postDataJSON() ?? {}) as Record<string, string>;
    const { id, session, device } = this.caller(request);

    if (pathname === '/auth/v1/.well-known/jwks.json') {
      return reply(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'e2e', alg: 'ES256', use: 'sig', key_ops: ['verify'] }] });
    }
    if (pathname === '/auth/v1/token') {
      if (searchParams.get('grant_type') === 'refresh_token') {
        const found = [...this.sessions].find(([, { refresh }]) => refresh === body.refresh_token);
        return found ? reply(200, this.tokens(found[0])) : authError(400, 'refresh_token_not_found');
      }
      if (body.email !== this.email || body.password !== PASSWORD) return authError(400, 'invalid_credentials');
      const created = randomUUID();
      this.sessions.set(created, { aal: 'aal1', refresh: '', factor: '' });
      return reply(200, this.tokens(created));
    }
    if (pathname.startsWith('/auth/v1/')) {
      if (!session) return authError(403, 'session_not_found');
      if (pathname === '/auth/v1/user' && this.userFails) return authError(400, 'bad_json');
      if (pathname === '/auth/v1/user') return reply(200, this.user());
      if (pathname === '/auth/v1/logout') {
        if (device) this.ended.add(device.id);
        this.sessions.delete(id);
        return reply(204);
      }
      if (pathname === '/auth/v1/factors') {
        if (this.factors.some((factor) => factor.friendly_name === body.friendly_name)) return authError(422, 'mfa_factor_name_conflict');
        const factor = this.addFactor('unverified', body.friendly_name);
        return reply(200, { id: factor.id, type: 'totp', friendly_name: factor.friendly_name, totp: { qr_code: QR, secret: SECRET, uri: `otpauth://totp/iaser:${EMAIL}?secret=${SECRET}&issuer=iaser` } });
      }
      const factor = this.factors.find((item) => pathname.includes(item.id));
      if (!factor) return authError(404, 'mfa_factor_not_found');
      if (request.method() === 'DELETE') {
        await this.holdDelete;
        if (factor.status === 'verified') this.verifiedDeleted += 1;
        this.factors = this.factors.filter((item) => item !== factor);
        return reply(200, { id: factor.id });
      }
      if (pathname.endsWith('/challenge')) return reply(200, { id: randomUUID(), type: 'totp', expires_at: Math.floor(Date.now() / 1000) + 300 });
      if (body.code !== CODE) return authError(422, 'mfa_verification_failed');
      factor.status = 'verified';
      session.aal = 'aal2';
      session.factor = factor.id;
      // 실제 Auth는 확인에 성공하면 다중 인증 전 세션과 확인하지 않은 인증 앱을 모두 지운다.
      for (const [key, other] of this.sessions) if (other.aal === 'aal1') this.sessions.delete(key);
      this.factors = this.factors.filter((item) => item.status === 'verified');
      return reply(200, this.tokens(id));
    }

    // RLS와 함수는 해제되지 않은 기기의 aal2 세션에만 답한다.
    if (pathname === '/rest/v1/devices') {
      if (this.listSilent) return;
      const list = device ? this.devices.map((item) => ({ ...item, live: !item.revoked_at && !this.ended.has(item.id) })) : [];
      await new Promise((resolve) => setTimeout(resolve, this.listDelay));
      return reply(200, list);
    }
    if (pathname === '/rest/v1/rpc/register_browser') {
      if (session?.aal !== 'aal2') return dbError(403, '42501', 'SESSION_NOT_ALLOWED');
      if (this.devices.some((item) => item.session_id === id)) return dbError(403, '42501', 'SESSION_ALREADY_REGISTERED');
      if (this.trusted.length === 0) this.trusted.push({ factor: session.factor, addedBy: null });
      if (this.trusted.every(({ factor }) => factor !== session.factor)) return dbError(403, '42501', 'FACTOR_NOT_TRUSTED');
      return reply(200, this.addDevice('browser', body.p_name!, id).id);
    }
    if (!device) return dbError(403, '42501', 'DEVICE_NOT_ALLOWED');
    if (pathname === '/rest/v1/rpc/trusted_factors') return reply(200, this.trusted.map(({ factor }) => factor));
    if (pathname === '/rest/v1/rpc/trust_factor') {
      if (this.trustFails) return reply(503, { message: 'unavailable' });
      this.trusted.push({ factor: body.p_factor_id!, addedBy: device.id });
      return reply(204);
    }
    if (pathname === '/rest/v1/rpc/revoke_device') {
      const target = this.devices.find((item) => item.id === body.p_device_id && !item.revoked_at);
      if (!target) return dbError(400, 'P0001', 'DEVICE_NOT_FOUND');
      this.revoke(target);
      return reply(204);
    }
    if (this.failures >= 5) return dbError(400, 'P0001', 'TOO_MANY_ATTEMPTS');
    const matches = this.pairingLive && body.p_code?.toUpperCase().replace(/[\s-]/g, '') === PAIRING.replace('-', '');
    if (!matches) this.failures += 1;
    if (pathname === '/rest/v1/rpc/check_pairing') {
      return reply(200, matches ? { found: true, runner_version: '0.1.0', expires_at: new Date(Date.now() + 600_000).toISOString() } : { found: false });
    }
    if (pathname === '/rest/v1/rpc/approve_pairing') {
      if (matches) this.pairingLive = false;
      if (this.approveLost) return route.abort('connectionreset');
      return reply(200, matches);
    }
    return reply(404, { message: pathname });
  }
}
