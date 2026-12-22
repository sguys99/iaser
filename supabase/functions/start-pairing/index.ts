// 로그인하지 않은 Mac이 기기 등록을 시작하는 공개 주소. 요청을 확인하고 횟수를 제한한 뒤 DB의 start_pairing을 부른다.
// 나머지 등록 동작은 사용자 토큰으로 DB 함수를 직접 부르고 권한도 거기서 확인한다.
// 브라우저에서 부를 일이 없어 CORS 헤더를 보내지 않는다.

const MAX_BODY_BYTES = 1024;

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

/** 본문을 읽는다. 길이 헤더는 없거나 틀릴 수 있어 실제로 받은 크기를 센다. 넘으면 null이다. */
async function readBody(req: Request): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for await (const chunk of req.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

/** 정한 필드 하나만 있는 본문에서 버전을 꺼낸다. 형식은 private.pairings의 제약과 같다. */
function runnerVersion(text: string): string | null {
  try {
    const body = JSON.parse(text);
    const version = body.runner_version;
    const valid = Object.keys(body).length === 1 && typeof version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(version);
    return valid ? version : null;
  } catch {
    return null;
  }
}

/**
 * 횟수를 세는 단위. IPv4는 주소 하나, IPv6는 한 가입자가 통째로 받는 /64다.
 *
 * cf-connecting-ip만 믿는다. Supabase 앞의 Cloudflare가 접속한 주소로 넣는 값이고, 클라이언트가 직접 보내면 Cloudflare가
 * 요청을 거부한다. x-forwarded-for는 클라이언트가 보낸 값 뒤에 실제 주소를 덧붙이므로 쓰지 않는다. x-real-ip, forwarded도
 * 쓰지 않는다. 값이 없거나 주소가 아니면 모두 한 단위로 묶어, 제한을 피하는 길이 되지 않게 한다.
 */
function network(ip: string): string {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip;
  if (!URL.canParse(`http://[${ip}]`)) return 'unknown';
  // URL이 줄여 쓴 형식으로 통일한 주소에서 ::를 0으로 되돌린다.
  const [head = [], tail = []] = new URL(`http://[${ip}]`).hostname.slice(1, -1).split('::')
    .map((part) => part.split(':').filter(Boolean));
  const zeros = Array<string>(8 - head.length - tail.length).fill('0');
  return [...head, ...zeros, ...tail].slice(0, 4).join(':');
}

/** 저장할 식별값. IPv4는 수가 적어 단순 해시로는 되찾을 수 있으므로 서버 관리자 키로 HMAC을 만든다. */
async function clientHash(ip: string, key: string): Promise<string> {
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hash = await crypto.subtle.sign('HMAC', hmac, encoder.encode(`start-pairing:${network(ip)}`));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function rpc(key: string, name: string, args: Record<string, string>) {
  const response = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: { apikey: key, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(name);
  return response.json();
}

Deno.serve(async (req) => {
  try {
    if (req.method !== 'POST') return reply(405, { error: 'METHOD_NOT_ALLOWED' }, { Allow: 'POST' });
    // JSON만 받는다. 다른 웹페이지가 사전 확인 없이 보내는 양식·일반 텍스트 요청도 여기서 막힌다.
    if (!/^application\/json\s*(;|$)/i.test(req.headers.get('content-type') ?? '')) {
      return reply(415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    const text = await readBody(req);
    if (text === null) return reply(413, { error: 'BODY_TOO_LARGE' });
    const version = runnerVersion(text);
    if (version === null) return reply(400, { error: 'INVALID_REQUEST' });

    const key: string = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')!).default;
    const hash = await clientHash(req.headers.get('cf-connecting-ip') ?? '', key);
    if ((await rpc(key, 'limit_pairing', { p_client_hash: hash })) !== true) {
      return reply(429, { error: 'TOO_MANY_REQUESTS' }, { 'Retry-After': '600' });
    }
    const [pairing] = await rpc(key, 'start_pairing', { p_runner_version: version });
    return reply(200, pairing);
  } catch {
    // 오류 내용에는 키, IP나 응답 일부가 섞일 수 있어 남기지 않는다. DB 쪽 원인은 DB 로그에서 본다.
    console.error('start-pairing 실패');
    return reply(500, { error: 'INTERNAL_ERROR' });
  }
});
