import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { chmod, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ERROR_CODES,
  isEvidence,
  isExpired,
  isRejection,
  isResponse,
  parseRequest,
  PROVIDERS,
  type Evidence,
  type Operation,
} from '@iaser/contract';
import { runChecks, workspaceVersion } from '@iaser/runner';
import {
  applyExampleFix,
  copyExample,
  EXAMPLE_CHECKS,
  fakeProvider,
  fixedClock,
  networkGuard,
} from '@iaser/testkit';
import { ESLint } from 'eslint';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { logoLine } from '../apps/cli/src/logo.ts';
import { run as cli } from '../apps/cli/src/run.ts';

const exec = promisify(execFile);
const repo = fileURLToPath(new URL('../', import.meta.url));
const source = 'apps/web/src/features/conversation/restoreMessages.ts';

describe('커넥터 계약 형식', async () => {
  const document = await readFile(join(repo, 'docs/connector-contract.md'), 'utf8');
  const examples = [...document.matchAll(/^```json\n([\s\S]*?)^```/gm)].map((m) => JSON.parse(m[1]!));
  const pairs = examples.filter((example) => 'request' in example);
  const submit = pairs.find((pair) => pair.request.op === 'submit').request;

  test('문서의 JSON 예시가 모두 검사를 통과한다', () => {
    expect(pairs).toHaveLength(17);
    for (const { request, response } of pairs) {
      expect(parseRequest(request), request.id).toEqual({ ok: true, request });
      expect(isResponse(request.op as Operation, response), `${request.id} 응답`).toBe(true);
    }
    const evidence = examples.filter((example) => !('request' in example));
    expect(evidence).toHaveLength(1);
    expect(isEvidence(evidence[0])).toBe(true);
  });

  test('시험표의 오류 코드와 규격의 오류 코드가 같다', () => {
    const table = document.slice(document.indexOf('\n## 3.'), document.indexOf('\n## 7.'));
    const codes = [...table.matchAll(/`([A-Z]+_[A-Z_]+|TIMEOUT)`/g)].map((m) => m[1]);
    expect([...new Set(codes)].sort()).toEqual([...ERROR_CODES].sort());
  });

  test('예시에서 필드를 하나라도 빼거나 더하거나 null로 바꾸면 거부한다', () => {
    for (const { request } of pairs) {
      for (const key of Object.keys(request)) {
        const missing = { ...request };
        delete missing[key];
        expect(parseRequest({ ...request, [key]: null }).ok, `${request.op}.${key} null`).toBe(false);
        // 세션이 생기기 전의 error·cancelResult만 sessionRef를 생략할 수 있다(5절).
        const optional = key === 'sessionRef' && ['error', 'cancelResult'].includes(request.op);
        expect(parseRequest(missing).ok, `${request.op}.${key} 누락`).toBe(optional);
      }
      expect(parseRequest({ ...request, extra: 1 }).ok).toBe(false);
    }
  });

  test('형식이 틀린 값과 지원하지 않는 규격을 구분해 거부한다', () => {
    const invalid = { ok: false, code: 'INVALID_REQUEST' };
    expect(parseRequest({ ...submit, v: 2 })).toEqual({ ok: false, code: 'UNSUPPORTED_VERSION' });
    for (const value of [null, undefined, 'submit', [], {}, { ...submit, v: '1' }]) {
      expect(parseRequest(value)).toEqual(invalid);
    }
    for (const change of [
      { op: 'exec' },
      { op: 'toString' },
      { provider: 'gemini' },
      { mode: 'admin' },
      { location: 'cloud' },
      { inputVersion: 0 },
      { inputVersion: 1.5 },
      { deadline: '2026-02-30T00:00:00Z' },
      { deadline: '2026-12-15T06:00:00+09:00' },
      { instruction: '' },
    ]) {
      expect(parseRequest({ ...submit, ...change }), JSON.stringify(change)).toEqual(invalid);
    }
  });

  test('결과 불명 보고에만 조회 구간 번호를 붙인다', () => {
    const timeout = pairs.find((pair) => pair.request.op === 'error').request;
    expect(parseRequest({ ...timeout, code: 'RESULT_UNKNOWN' }).ok).toBe(false);
    expect(parseRequest({ ...timeout, code: 'RESULT_UNKNOWN', lookupSeq: 5 }).ok).toBe(true);
    expect(parseRequest({ ...timeout, lookupSeq: 5 }).ok).toBe(false);
  });

  test('검토 요약의 차단 의견은 전체 의견보다 많을 수 없다', () => {
    const review = pairs.find((pair) => pair.request.summary?.findings !== undefined).request;
    const summary = { ...review.summary, findings: 1, blocking: 2 };
    expect(parseRequest({ ...review, summary }).ok).toBe(false);
  });

  test('거부 응답은 정해진 필드만 담는다', () => {
    expect(isRejection({ id: 'q1', code: 'ID_CONFLICT' })).toBe(true);
    expect(isRejection({ id: 'q1', code: 'ID_CONFLICT', seq: 1, state: 'queued' })).toBe(true);
    expect(isRejection({ id: 'q1', code: 'ID_CONFLICT', message: '원시 오류' })).toBe(false);
  });

  test('고정 시계로 만료 시각에 도달한 순간을 판정한다', () => {
    const until = '2026-12-15T05:01:00Z';
    const clock = fixedClock('2026-12-15T05:00:59.999Z');
    expect(isExpired(until, clock)).toBe(false);
    clock().setFullYear(2030);
    expect(clock().toISOString()).toBe('2026-12-15T05:00:59.999Z');
    expect(isExpired(until, fixedClock(until))).toBe(true);
  });
});

describe('외부 네트워크 차단 장치', () => {
  // 192.0.2.0/24는 문서용 주소라 차단에 실패해도 실제 서버에 닿지 않는다.
  const target = 'http://192.0.2.1:8080/';
  let guard: Awaited<ReturnType<typeof networkGuard>>;
  beforeAll(async () => {
    guard = await networkGuard();
  });
  afterAll(() => guard.close());

  /** 막힌 대상만 돌려준다. */
  const during = async (action: () => Promise<unknown>) => {
    const before = (await guard.blocked()).length;
    await expect(action()).rejects.toThrow();
    return (await guard.blocked()).slice(before);
  };

  test('시험 프로세스의 연결을 막고 센다', async () => {
    expect(await during(() => fetch(target))).toEqual(['192.0.2.1:8080']);
    const udp = createSocket('udp4');
    expect(await during(async () => udp.send('x', 53, '192.0.2.1'))).toEqual(['192.0.2.1:udp']);
    expect(await during(async () => udp.connect(53, '192.0.2.1'))).toEqual(['192.0.2.1:53']);
    udp.close();
  });

  test('자식과 손자 Node 프로세스의 연결을 막고 센다', async () => {
    const child = `await fetch('${target}')`;
    const node = (code: string) =>
      exec('node', ['--input-type=module', '-e', code], { env: guard.env });
    expect(await during(() => node(child))).toEqual(['192.0.2.1:8080']);
    const parent = `import { execFileSync } from 'node:child_process';
      execFileSync('node', ['--input-type=module', '-e', ${JSON.stringify(child)}]);`;
    expect(await during(() => node(parent))).toEqual(['192.0.2.1:8080']);
  });

  test('Node가 아닌 프로그램의 연결도 막고 센다', async () => {
    const run = (file: string, ...args: string[]) => exec(file, args, { env: guard.env });
    expect(await during(() => run('curl', '-sSf', target))).toEqual([target]);
    expect(await during(() => run('curl', '-sSf', 'https://iaser.invalid/'))).toEqual([
      'iaser.invalid:443',
    ]);
    expect(await during(() => run('git', 'ls-remote', 'https://iaser.invalid/a.git'))).toEqual([
      'iaser.invalid:443',
    ]);
    // SSH는 연결을 시도하기 전에 Git이 거부하므로 횟수에 잡히지 않는다.
    await expect(run('git', 'ls-remote', 'ssh://git@iaser.invalid/a.git')).rejects.toThrow(
      /not allowed/,
    );
  });

  test('자식 프로세스에 인증 정보와 계정 경로를 넘기지 않는다', async () => {
    const secrets = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];
    const before = { ...process.env };
    for (const name of secrets) process.env[name] = '새면 안 되는 값';
    const isolated = await networkGuard();
    try {
      const { stdout } = await exec('node', ['-p', 'JSON.stringify(process.env)'], {
        env: isolated.env,
      });
      expect(stdout).not.toContain('새면 안 되는 값');
      expect(JSON.parse(stdout).HOME).not.toBe(homedir());
    } finally {
      await isolated.close();
      for (const name of secrets) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  });
});

describe('중복 메시지 예제', () => {
  let guard: Awaited<ReturnType<typeof networkGuard>>;
  const copies: Awaited<ReturnType<typeof copyExample>>[] = [];
  const copy = async () => {
    const example = await copyExample();
    copies.push(example);
    return example;
  };
  beforeAll(async () => {
    guard = await networkGuard();
  });
  afterAll(async () => {
    await guard.close();
    await Promise.all(copies.map((example) => example.remove()));
  });

  test('새 사본마다 기준 커밋과 오류가 같고, 두 공급자의 수정 뒤 외부 호출과 과금 없이 통과한다', async () => {
    const versions: string[] = [];
    for (const provider of PROVIDERS) {
      const { workspace, base } = await copy();
      const check = () => runChecks({ workspace, base, checks: EXAMPLE_CHECKS, env: guard.env });
      // 예제를 고치면 이 값도 바꾼다. 다른 기기에서도 같아야 한다.
      expect(base).toBe('a724c0987b44527292e085b922996361d5202c6d');

      const before = await check();
      expect(before.version).toBe(base);
      expect(before.checks.map((c) => [c.command, c.exitCode])).toEqual([
        ['pnpm test reopen', 1],
        ['pnpm run typecheck', 0],
      ]);
      expect(before.checks[0]!.output).toContain('✖ 다시 열어도 마지막 메시지를 한 번만 보여 준다');
      expect(before.checks[0]!.output).toMatch(/tests 12\n[\s\S]*pass 11\n[\s\S]*fail 1\n/);

      const fake = fakeProvider({
        provider,
        clock: fixedClock('2026-12-18T05:02:15Z'),
        edit: applyExampleFix,
      });
      const run = { accountId: 'a1', instruction: '중복 메시지를 고쳐 줘.', workspace };
      await fake.start({ ...run, runId: 'r0', mode: 'readonly' });
      expect(await workspaceVersion(workspace, base)).toBe(base);
      const result = await fake.start({ ...run, runId: 'r1', mode: 'write' });
      expect(result).toMatchObject({ cost: 'included', stop: { reason: 'finished' } });
      expect(await fake.lookup('r1')).toBe(result);

      const after = await check();
      expect(after.version).toMatch(/^h:[0-9a-f]{64}$/);
      expect(after.checks.map((c) => c.exitCode)).toEqual([0, 0]);
      expect(after.checks[0]!.output).toMatch(/tests 12\n[\s\S]*pass 12\n[\s\S]*fail 0\n/);
      const record = ({ command, exitCode, version }: (typeof after.checks)[number]) => ({
        command,
        exitCode: exitCode!,
        version,
      });
      const evidence: Evidence = {
        runId: 'r1',
        sessionRef: result.sessionRef,
        changesRef: 'local1',
        baseVersion: base,
        reproduction: record(before.checks[0]!),
        checkSetRef: 'checks1',
        version: after.version,
        checks: after.checks.map(record),
      };
      expect(isEvidence(evidence)).toBe(true);

      versions.push(after.version);
      expect(fake.calls).toEqual([
        { runId: 'r0', accountId: 'a1', mode: 'readonly', at: '2026-12-18T05:02:15.000Z' },
        { runId: 'r1', accountId: 'a1', mode: 'write', at: '2026-12-18T05:02:15.000Z' },
      ]);
      expect(fake.charges).toEqual([]);
    }
    expect(versions[0]).toBe(versions[1]);
    expect(await guard.blocked()).toEqual([]);
  });

  test('가짜 공급자는 구독에 포함되지 않은 비용을 과금 기록에 남긴다', async () => {
    const fake = fakeProvider({ provider: 'codex', clock: fixedClock('2026-12-18T05:00:00Z'), cost: 'unknown' });
    await fake.start({ runId: 'r1', accountId: 'a1', mode: 'write', instruction: '-', workspace: '-' });
    expect(fake.charges).toEqual([{ runId: 'r1', cost: 'unknown' }]);
    expect(await fake.lookup('r2')).toBe('unknown');
    // 같은 실행을 다시 불러도 한 번으로 합치지 않아야 중복 실행이 드러난다.
    await fake.start({ runId: 'r1', accountId: 'a1', mode: 'write', instruction: '-', workspace: '-' });
    expect(fake.calls).toHaveLength(2);
    expect(fake.charges).toHaveLength(2);
  });

  test('버전 해시는 추가·변경·삭제·모드·링크와 숨긴 변경을 모두 구분한다', async () => {
    const { workspace, base } = await copy();
    const version = () => workspaceVersion(workspace, base);
    const git = (...args: string[]) => exec('git', args, { cwd: workspace, env: guard.env });
    const file = join(workspace, source);
    const seen = [await version()];
    /** 바꿀 때마다 처음 보는 버전이어야 한다. */
    const changed = async () => {
      const next = await version();
      expect(seen).not.toContain(next);
      seen.push(next);
      return next;
    };

    const original = await readFile(file, 'utf8');
    await writeFile(file, `${original}// 변경\n`);
    const modified = await changed();
    await chmod(file, 0o755);
    await changed();
    await chmod(file, 0o644);
    await git('add', '--all');
    expect(await version(), '스테이징은 버전을 바꾸지 않는다').toBe(modified);
    const staged = (await git('diff', '--cached', '--name-only')).stdout;
    expect(staged, '버전을 구해도 사용자의 스테이징은 그대로다').toBe(`${source}\n`);
    await git('update-index', '--assume-unchanged', source);
    await writeFile(file, `${original}// 숨긴 변경\n`);
    await changed();
    await writeFile(file, original);
    expect(await version(), '되돌리면 기준 커밋이다').toBe(base);

    await chmod(file, 0o755);
    await changed();
    await chmod(file, 0o644);
    await writeFile(join(workspace, '새 파일.txt'), 'a');
    await changed();
    await rename(join(workspace, '새 파일.txt'), join(workspace, '다른 이름.txt'));
    await changed();
    await rm(join(workspace, '다른 이름.txt'));
    await symlink('package.json', join(workspace, '다른 이름.txt'));
    await changed();
    await writeFile(join(workspace, '.git/info/exclude'), '숨김.txt\n');
    await writeFile(join(workspace, '숨김.txt'), 'a');
    await changed();
    await rm(file);
    await changed();
    await writeFile(join(workspace, 'node_modules.log'), 'a');
    await changed();
  });

  test('버전 해시는 정해진 직렬화와 같다', async () => {
    const { workspace, base } = await copy();
    await writeFile(join(workspace, 'package.json'), '{}');
    await rm(join(workspace, source));
    // Git은 변경·삭제와 추가를 따로 알려 주므로 추가한 경로를 맨 앞에 둬 정렬까지 확인한다.
    await symlink('package.json', join(workspace, 'a-link'));
    await writeFile(join(workspace, 'b.sh'), 'b', { mode: 0o755 });
    const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
    const fields = [
      base,
      ...['a-link', 'A', '120000', sha256('package.json')],
      ...[source, 'D', '000000', ''],
      ...['b.sh', 'A', '100755', sha256('b')],
      ...['package.json', 'M', '100644', sha256('{}')],
    ];
    const expected = `h:${sha256(fields.map((field) => `${field}\0`).join(''))}`;
    expect(await workspaceVersion(workspace, base)).toBe(expected);
  });

  test('신호로 끝난 검사는 통과가 아니고 부모의 환경 변수는 검사에 넘어가지 않는다', async () => {
    const { workspace, base } = await copy();
    process.env.IASER_TEST_LEAK = '1';
    try {
      const { checks } = await runChecks({
        workspace,
        base,
        env: guard.env,
        checks: [
          ['node', '-e', "process.kill(process.pid, 'SIGKILL')"],
          ['node', '-e', 'process.exit(process.env.IASER_TEST_LEAK ? 1 : 0)'],
        ],
      });
      expect(checks.map((c) => c.exitCode)).toEqual([null, 0]);
    } finally {
      delete process.env.IASER_TEST_LEAK;
    }
  });

  test('빈 검사 목록과 검사 중 바뀐 사본은 결과로 인정하지 않는다', async () => {
    const { workspace, base } = await copy();
    const options = { workspace, base, env: guard.env };
    await expect(runChecks({ ...options, checks: [] })).rejects.toThrow('CHECK_MISSING');
    const write = "require('fs').writeFileSync('생성됨.txt', '')";
    await expect(runChecks({ ...options, checks: [['node', '-e', write]] })).rejects.toThrow(
      'VERSION_CHANGED',
    );
  });
});

describe('CLI', () => {
  const dark = { COLORFGBG: '15;0', TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  const logo = (env: NodeJS.ProcessEnv, options = {}) =>
    logoLine({ env, tty: true, color: true, ascii: false, version: '0.1.0', ...options });

  test('로고 줄은 확정한 터미널 조건을 따른다', () => {
    const plain = '▞ iaser 0.1.0\n';
    const styled = '\x1b[1miaser\x1b[0m\x1b[2m 0.1.0\x1b[0m\n';
    expect(logo(dark)).toBe(`\x1b[38;2;220;224;74m▞\x1b[0m ${styled}`);
    expect(logo({ ...dark, COLORTERM: undefined })).toBe(`\x1b[38;5;185m▞\x1b[0m ${styled}`);
    expect(logo({ ...dark, COLORFGBG: '0;15' }), '밝은 바탕').toBe(plain);
    expect(logo({ ...dark, COLORFGBG: undefined }), '바탕을 모름').toBe(plain);
    expect(logo({ COLORFGBG: '15;0', TERM: 'xterm' }), '16색').toBe(plain);
    expect(logo({ ...dark, NO_COLOR: '1' })).toBe(plain);
    expect(logo(dark, { color: false })).toBe(plain);
    expect(logo(dark, { ascii: true })).toBe('iaser 0.1.0\n');
    expect(logo({ ...dark, TERM: 'dumb' })).toBe('iaser\n');
    expect(logo(dark, { tty: false }), '파이프').toBe('');
  });

  test('로고는 표준 오류에만 쓰고 결과는 표준 출력에 쓴다', () => {
    for (const args of [[], ['--help']]) {
      const output = cli(args, {}, true);
      expect(output).toMatchObject({ stderr: '▞ iaser 0.1.0\n', exitCode: 0 });
      expect(output.stdout).toContain('사용법');
    }
    expect(cli(['--version'], {}, true)).toEqual({ stdout: '0.1.0\n', stderr: '▞ iaser\n', exitCode: 0 });
    for (const args of [['show'], ['--yes'], ['--color=always']]) {
      expect(cli(args, {}, true)).toMatchObject({ stdout: '', exitCode: 2 });
    }
  });

  test('파이프로 실행하면 로고와 색이 없다', async () => {
    const main = join(repo, 'apps/cli/src/main.ts');
    const env = { ...dark, PATH: process.env.PATH };
    expect(await exec(main, ['--version'], { env })).toEqual({ stdout: '0.1.0\n', stderr: '' });
    const help = await exec(main, ['--help'], { env });
    expect(help.stderr).toBe('');
    expect(help.stdout).not.toContain('\x1b');
    expect(help.stdout).not.toContain('▞');
    await expect(exec(main, ['show'], { env })).rejects.toMatchObject({ code: 2, stdout: '' });
  });
});

describe('저장소 경계', () => {
  test('줄 끝을 바꾸는 Git 설정에서도 커밋한 바이트 그대로 받는다', async () => {
    const path = 'examples/duplicate-message/package.json';
    const { stdout } = await exec('git', ['check-attr', 'text', '--', path], { cwd: repo });
    expect(stdout).toBe(`${path}: text: unset\n`);
  });

  test('패키지 경계를 넘는 import를 ESLint가 막는다', async () => {
    const eslint = new ESLint({ cwd: repo });
    const boundary = async (filePath: string, code: string) => {
      const [result] = await eslint.lintText(code, { filePath: join(repo, filePath) });
      return result!.messages.filter((m) => m.ruleId?.startsWith('no-restricted-')).length;
    };
    for (const [file, code] of [
      ['packages/contract/src/a.ts', "import 'node:fs';"],
      ['packages/contract/src/a.ts', "export * from '../../testkit/src/clock.ts';"],
      ['packages/contract/src/a.ts', "await import('node:fs');"],
      ['apps/cli/src/a.ts', "import '@iaser/runner';"],
      ['apps/cli/src/a.ts', "import type {} from '../../runner/src/version.ts';"],
      ['apps/cli/src/a.ts', "await import('@iaser/runner');"],
      ['apps/web/src/a.tsx', "import '@iaser/runner';"],
      ['apps/desktop/src/a.ts', "import '@iaser/runner/x';"],
      ['apps/runner/src/a.ts', "import '@iaser/testkit';"],
      ['apps/web/src/a.ts', "import '../../../packages/testkit/src/index.ts';"],
    ] as const) {
      expect(await boundary(file, code), `${file}: ${code}`).toBe(1);
    }
    expect(await boundary('apps/cli/src/a.ts', "import '@iaser/contract'; import './runner.ts';")).toBe(0);
    expect(await boundary('packages/testkit/src/a.ts', "import '@iaser/runner';")).toBe(0);
  });

  test('저장소 파일에 개인 경로, 이메일, 인증 파일과 비밀값이 없다', async () => {
    const git = async (...args: string[]) =>
      (await exec('git', args, { cwd: repo, maxBuffer: Infinity })).stdout;
    const listed = await git('ls-files', '-z', '--cached', '--others', '--exclude-standard');
    const email = (await git('config', '--default', '', 'user.email')).trim();
    // 컨테이너의 /root처럼 사용자 이름이 없는 홈은 개인 경로가 아니다.
    const home = /^\/(Users|home)\/./.test(homedir()) ? homedir() : '';
    const personal = [home, email].filter(Boolean);
    const patterns = [
      /\/(Users|home)\/[a-z0-9_.-]+\//i,
      /\b(sk-(ant-|proj-)?|ghp_|github_pat_|xox[bap]-|AKIA)[A-Za-z0-9_-]{16,}/,
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    ];
    const authFile = /^(\.env(?!\.example$)(\..+)?|auth\.json|\.credentials\.json|.+\.pem)$/;
    const found: string[] = [];
    for (const path of listed.split('\0').filter(Boolean)) {
      const content = await readFile(join(repo, path), 'utf8').catch((error) => {
        // 지웠지만 아직 커밋하지 않은 파일과 폴더를 가리키는 링크.
        if (['ENOENT', 'EISDIR'].includes(error.code)) return '';
        throw error;
      });
      // 외부에서 가져온 스킬에는 예시 경로와 키 모양 문자열이 있어 이 기기의 값만 찾는다.
      const vendored = path.startsWith('.claude/') || path.startsWith('.agents/');
      if (
        authFile.test(basename(path)) ||
        personal.some((value) => content.includes(value)) ||
        (!vendored && patterns.some((pattern) => pattern.test(content)))
      ) {
        found.push(path);
      }
    }
    expect(found).toEqual([]);
  });
});
