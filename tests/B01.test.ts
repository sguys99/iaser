import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { access, chmod, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker, type WorkerOptions } from 'node:worker_threads';
import {
  ERROR_CODES,
  isEvidence, isReview,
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
    const [evidence, review] = [false, true].map((opinion) => examples.filter((example) => !('request' in example) && 'findings' in example === opinion)) as [unknown[], unknown[]];
    expect([evidence, review].map(({ length }) => length)).toEqual([1, 1]);
    expect(isReview(review[0])).toBe(true);
    expect(isEvidence(evidence[0])).toBe(true);
    expect(isEvidence({ ...evidence[0] as object, checks: [] }), '빈 검사 목록').toBe(false);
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
    // 요청 ID를 알 수 없을 때만 null이다. 빠뜨리거나 비울 수는 없다.
    expect(isRejection({ id: null, code: 'INVALID_REQUEST' })).toBe(true);
    for (const id of [undefined, '', 1]) expect(isRejection({ id, code: 'INVALID_REQUEST' })).toBe(false);
    expect(isRejection({ code: 'INVALID_REQUEST' })).toBe(false);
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

  test('워커 스레드의 연결을 막고 센다', async () => {
    const code = `require('node:net').connect(8080, '192.0.2.1')`;
    const work = (options?: WorkerOptions) =>
      new Promise((resolve, reject) => {
        new Worker(code, { eval: true, ...options }).on('error', reject).on('exit', resolve);
      });
    for (const options of [{}, { env: {} }, { execArgv: [] }]) {
      expect(await during(() => work(options)), JSON.stringify(options)).toEqual(['192.0.2.1:8080']);
    }
    const nested = `new (require('node:worker_threads').Worker)(${JSON.stringify(code)}, { eval: true })`;
    expect(await during(() => exec('node', ['-e', nested], { env: guard.env }))).toEqual([
      '192.0.2.1:8080',
    ]);
  });

  test('워커가 받지 못하는 실행 인수로 띄운 프로세스에서도 워커를 막는다', async () => {
    const code = `const { networkGuard } = await import('@iaser/testkit');
      const guard = await networkGuard();
      const { Worker } = await import('node:worker_threads');
      const connect = "require('node:net').connect(8080, '192.0.2.1')";
      await new Promise((done) => new Worker(connect, { eval: true }).on('error', done).on('exit', done));
      console.log(await guard.blocked());
      await guard.close();`;
    const args = ['--max-old-space-size=500', '-e', code];
    const { stdout } = await exec('node', args, { cwd: repo });
    expect(stdout).toBe("[ '192.0.2.1:8080' ]\n");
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
      const check = () => runChecks({ workspace, base, checks: EXAMPLE_CHECKS, env: guard.env, scope: null });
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

  /** 사본에 준비 작업을 커밋한 뒤 그 커밋을 기준으로 삼는다. */
  const prepare = async (files: Record<string, string> = {}) => {
    const { workspace } = await copy();
    const git = async (...args: string[]) => {
      const identity = ['-c', 'user.name=iaser', '-c', 'user.email=iaser@example.com'];
      return (await exec('git', [...identity, ...args], { cwd: workspace, env: guard.env })).stdout;
    };
    const write = async (path: string, content: string) => {
      await mkdir(dirname(join(workspace, path)), { recursive: true });
      await writeFile(join(workspace, path), content);
    };
    for (const [path, content] of Object.entries(files)) await write(path, content);
    await git('add', '--all');
    await git('commit', '--quiet', '--allow-empty', '--message=준비');
    const base = (await git('rev-parse', 'HEAD')).trim();
    const version = () => workspaceVersion(workspace, base);
    expect(await version()).toBe(base);
    return { workspace, base, git, write, version };
  };
  const hashed = /^h:[0-9a-f]{64}$/;

  test('기준 커밋의 .gitignore만 따르고 새 규칙이 숨긴 파일은 버전에 드러난다', async () => {
    const ignored = await prepare({ 'sub/.gitignore': 'out/\n*.tmp\n!keep.tmp\n' });
    await ignored.write('sub/out/a.js', '');
    await ignored.write('sub/deep/a.tmp', '');
    expect(await ignored.version(), '기준 커밋의 하위 규칙이 무시하는 파일').toBe(ignored.base);
    await ignored.write('sub/deep/keep.tmp', '');
    const kept = await ignored.version();
    expect(kept, '다시 포함한 파일').toMatch(hashed);
    await ignored.write('new/.gitignore', '*\n');
    const hidden = await ignored.version();
    expect(hidden, '자신까지 숨긴 .gitignore').not.toBe(kept);
    await ignored.write('new/evil.ts', '');
    const evil = await ignored.version();
    expect(evil, '새 .gitignore가 숨긴 파일').not.toBe(hidden);
    await ignored.write('sub/.gitignore', '*\n');
    const edited = await ignored.version();
    await ignored.write('sub/evil.ts', '');
    expect(await ignored.version(), '바꾼 .gitignore가 숨긴 파일').not.toBe(edited);
  });

  test('Git 속성과 관계없이 줄 끝 변경이 버전에 드러난다', async () => {
    const crlf = await prepare({ '.gitattributes': '* text=auto\n' });
    const text = await readFile(join(crlf.workspace, source), 'utf8');
    await crlf.write(source, text.replaceAll('\n', '\r\n'));
    expect(await crlf.version(), '줄 끝 변경').toMatch(hashed);
  });

  test('버전을 구할 때 저장소 설정의 훅·필터·fsmonitor를 실행하지 않는다', async () => {
    const programs = await prepare();
    const ran = join(programs.workspace, '.git/ran');
    await programs.git('config', 'filter.hide.clean', `touch '${ran}'; cat .git/original`);
    await programs.write('.git/original', await readFile(join(programs.workspace, source), 'utf8'));
    await programs.write('.git/info/attributes', 'restoreMessages.ts filter=hide\n');
    await programs.write(source, '// 변경\n');
    expect(await programs.version(), '필터가 숨긴 변경').toMatch(hashed);

    await programs.git('config', 'core.fsmonitor', `touch '${ran}'; false`);
    await programs.git('config', 'hook.spy.command', `touch '${ran}'`);
    await programs.git('config', 'hook.spy.event', 'post-index-change');
    await programs.write('.git/hooks/post-index-change', `#!/bin/sh\ntouch '${ran}'\n`);
    await chmod(join(programs.workspace, '.git/hooks/post-index-change'), 0o755);
    expect(await programs.version()).toMatch(hashed);
    await expect(access(ran), '훅·필터·fsmonitor 실행').rejects.toThrow('ENOENT');
  });

  test('중간 폴더가 링크로 바뀌면 버전에 드러난다', async () => {
    // 추적 경로의 중간 폴더를 내용이 같은 바깥 폴더로 가는 링크로 바꾼다.
    const linked = await prepare();
    const outside = await prepare();
    await rename(join(linked.workspace, 'apps'), join(linked.workspace, '.git/apps'));
    await symlink(join(outside.workspace, 'apps'), join(linked.workspace, 'apps'));
    expect(await linked.version(), '링크로 바뀐 중간 폴더').toMatch(hashed);
  });

  test('작업 사본이 저장소의 최상위 폴더가 아니면 버전을 만들지 않는다', async () => {
    const moved = await prepare();
    const outside = await prepare();
    await moved.git('config', 'core.worktree', outside.workspace);
    await moved.write(source, '// 변경\n');
    await expect(moved.version(), '다른 작업 폴더').rejects.toThrow('최상위 폴더');
    await expect(workspaceVersion(join(outside.workspace, 'apps'), outside.base)).rejects.toThrow(
      '최상위 폴더',
    );
  });

  test('하위 저장소가 있으면 버전을 만들지 않는다', async () => {
    // 하위 저장소는 등록 여부와 관계없이 내용을 식별할 수 없으므로 멈춘다.
    const nested = await prepare();
    const outside = await prepare();
    await exec('git', ['clone', '--quiet', outside.workspace, 'module'], {
      cwd: nested.workspace,
      env: guard.env,
    });
    await expect(nested.version(), '추적하지 않는 하위 저장소').rejects.toThrow('하위 저장소');
    await nested.git('add', 'module');
    await nested.git('config', 'submodule.module.ignore', 'all');
    await nested.git('commit', '--quiet', '--message=하위 모듈');
    const withModule = (await nested.git('rev-parse', 'HEAD')).trim();
    await expect(workspaceVersion(nested.workspace, withModule)).rejects.toThrow('하위 저장소');
  });

  test('목록을 읽을 수 없는 폴더가 있으면 버전을 만들지 않는다', async () => {
    const { workspace, write, version } = await prepare();
    await write('h/e.mjs', '');
    for (const [folder, mode] of [['h', 0o111], ['h', 0], ['apps', 0o111]] as const) {
      await chmod(join(workspace, folder), mode);
      try {
        await expect(version(), `${folder} ${mode}`).rejects.toThrow('읽을 수 없는 폴더');
      } finally {
        await chmod(join(workspace, folder), 0o755);
      }
    }
  });

  test('최상위 밖의 .git 항목이 있으면 버전을 만들지 않는다', async () => {
    const files = { 'sub/.gitignore': 'out/\n.git\n', 'sub/a.js': '' };
    for (const path of ['q/.git/e.mjs', 'sub/.git/e.js', 'sub/.git']) {
      const { write, version } = await prepare(files);
      await write(path, '');
      await expect(version(), path).rejects.toThrow('하위 저장소');
    }
    const { base, git, version } = await prepare(files);
    await git('init', '--quiet', 'sub/out');
    expect(await version(), '무시된 폴더 안').toBe(base);
    await git('init', '--quiet', 'sub');
    await expect(version(), '규칙 파일이 있는 추적 폴더').rejects.toThrow('하위 저장소');
  });

  test('추적하지 않는 FIFO와 소켓이 있으면 버전을 만들지 않는다', async () => {
    const { workspace, version } = await prepare();
    await exec('mkfifo', [join(workspace, 'p')]);
    await expect(version(), 'FIFO').rejects.toThrow('파일이나 링크가 아닌 항목');
    await rm(join(workspace, 'p'));
    // 소켓 경로는 길이 제한이 있어 작업 폴더를 기준으로 만든다.
    const listen = "require('net').createServer().listen('s', () => process.kill(process.pid, 'SIGKILL'))";
    await expect(exec('node', ['-e', listen], { cwd: workspace })).rejects.toThrow();
    await expect(version(), '소켓').rejects.toThrow('파일이나 링크가 아닌 항목');
  });

  test('폴더에만 맞는 규칙과 대소문자가 다른 규칙으로 파일을 숨기지 못한다', async () => {
    const { base, write, version } = await prepare({
      '.gitignore': 'node_modules\nout/\n*.log\ndeep/*\n!deep/keep/\n:(top)x\n',
    });
    await write('a/out/b/c.js', '');
    await write('deep/drop/a.js', '');
    await write('a.log', '');
    await write(':(top)x', '');
    expect(await version()).toBe(base);
    const seen = [base];
    for (const path of ['out', 'EVIL.LOG', 'deep/keep/a.js']) {
      await write(path, '');
      const next = await version();
      expect(seen, path).not.toContain(next);
      seen.push(next);
    }
  });

  test('깨끗한 git worktree 사본은 기준 커밋이다', async () => {
    const { workspace, base, git } = await prepare();
    await git('worktree', 'add', '--quiet', '--detach', '.git/사본');
    const linked = join(workspace, '.git/사본');
    expect(await workspaceVersion(linked, base)).toBe(base);
    await writeFile(join(linked, 'a.txt'), '');
    expect(await workspaceVersion(linked, base)).toMatch(hashed);
  });

  test('한글 이름의 정규화 방식이 달라도 깨끗한 사본은 기준 커밋이다', async () => {
    for (const form of ['NFC', 'NFD']) {
      const { workspace, git, write } = await prepare();
      await git('config', 'core.precomposeUnicode', 'false');
      await write('각/.gitignore'.normalize(form), '무시.txt\n'.normalize('NFC'));
      await write('각/한.txt'.normalize(form), '');
      await git('add', '--all');
      await git('commit', '--quiet', '--message=한글 이름');
      const base = (await git('rev-parse', 'HEAD')).trim();
      // Linux에서는 정규화가 다르면 다른 이름이므로 폴더는 그대로 두고 파일 이름을 규칙과 같은 NFC로 만든다.
      const ignored = '무시.txt'.normalize(process.platform === 'darwin' ? form : 'NFC');
      await write(`${'각'.normalize(form)}/${ignored}`, '');
      expect(await workspaceVersion(workspace, base), form).toBe(base);
      await write('각/새 파일.txt'.normalize(form), '');
      expect(await workspaceVersion(workspace, base), form).toMatch(hashed);
    }
  });

  test('기준 .gitignore를 폴더로 바꿔 규칙을 지울 수 없다', async () => {
    const { workspace, git, write } = await prepare();
    await write('.gitignore', '*.log\n');
    await write('fixtures/.gitignore', '!*.log\n');
    await git('add', '--all');
    await git('commit', '--quiet', '--message=규칙');
    await rm(join(workspace, 'fixtures/.gitignore'));
    await write('fixtures/.gitignore/파일', '');
    await write('fixtures/a.log', '');
    await expect(workspaceVersion(workspace, 'HEAD')).rejects.toThrow('.gitignore');
  });

  test('UTF-8이 아닌 이름이 있으면 버전을 만들지 않는다', async () => {
    const { workspace, git } = await prepare();
    const name = Buffer.from([0x66, 0xff]);
    // macOS에서는 이런 이름의 파일을 만들 수 없어 트리 객체로 만든다.
    const blob = (await git('rev-parse', 'HEAD:package.json')).trim();
    const entry = Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]);
    const input = { cwd: workspace, env: guard.env, input: entry };
    const tree = execFileSync('git', ['mktree', '-z'], input).toString().trim();
    const base = (await git('commit-tree', tree, '-m', '이름')).trim();
    await expect(workspaceVersion(workspace, base), '추적').rejects.toThrow('UTF-8');
    if (process.platform !== 'linux') return;
    await writeFile(Buffer.concat([Buffer.from(`${workspace}/`), name]), '');
    await expect(workspaceVersion(workspace, 'HEAD'), '미추적').rejects.toThrow('UTF-8');
  });

  test('없는 객체를 받으려고 저장소에 적힌 프로그램을 실행하지 않는다', async () => {
    const { workspace, git } = await prepare();
    const ran = join(workspace, '.git/ran');
    await git('config', 'core.repositoryFormatVersion', '1');
    await git('config', 'extensions.partialClone', 'origin');
    await git('config', 'remote.origin.url', workspace);
    await git('config', 'remote.origin.promisor', 'true');
    await git('config', 'remote.origin.uploadpack', `touch '${ran}'; false`);
    await expect(workspaceVersion(workspace, '1'.repeat(40))).rejects.toThrow();
    await expect(access(ran)).rejects.toThrow('ENOENT');
  });

  test('기준 커밋을 다른 객체로 바꿔 보여 주는 설정을 따르지 않는다', async () => {
    const { base, git, write, version } = await prepare();
    await write('a.txt', '');
    await git('add', '--all');
    await git('commit', '--quiet', '--message=다른 커밋');
    await git('tag', '--annotate', '--message=-', 'other');
    await git('replace', '--force', base, 'other');
    const changed = await version();
    await git('replace', '--delete', base);
    expect(changed).toBe(await version());
  });

  test('.gitignore가 9,000개여도 버전을 만든다', async () => {
    const folder = 'd'.repeat(60);
    const rules = Array.from({ length: 9000 }, (_, i) => [`${folder}/${i}/.gitignore`, 't\n']);
    await prepare(Object.fromEntries(rules));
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
        scope: null,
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
    const options = { workspace, base, env: guard.env, scope: null };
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
      ['apps/web/src/a.ts', "type A = import('@iaser/runner').Connector;"],
      ['apps/web/src/a.ts', 'await import(`@iaser/runner`);'],
      ['apps/web/src/a.ts', "await import('@iaser/' + 'runner');"],
      ['apps/web/src/a.ts', "import '@iaser/cli';"],
      ['apps/web/src/a.ts', "import '../../cli/src/run.ts';"],
      ['apps/runner/src/a.ts', "import '../../cli/src/run.ts';"],
      ['apps/runner/src/a.ts', "import '@iaser/web';"],
      ['apps/runner/src/a.ts', "import './../../web/src/App.tsx';"],
      ['apps/cli/src/a.ts', "import '../../../apps/desktop/src/a.ts';"],
      ['apps/runner/src/a.ts', "import { createRequire } from 'node:module';"],
      ['packages/contract/src/a.ts', "import './../../testkit/src/clock.ts';"],
      ['packages/contract/src/a.ts', "type A = import('node:fs').Stats;"],
      ['apps/web/src/a.mts', "import '@iaser/runner';"],
      ['apps/web/src/a.cts', "import '@iaser/runner';"],
      ['apps/web/src/a.jsx', "import '@iaser/runner';"],
    ] as const) {
      expect(await boundary(file, code), `${file}: ${code}`).toBe(1);
    }
    expect(await boundary('apps/cli/src/a.ts', "import '@iaser/contract'; import './runner.ts';")).toBe(0);
    expect(await boundary('packages/testkit/src/a.ts', "import '@iaser/runner';")).toBe(0);
    expect(await boundary('apps/desktop/src/a.ts', "import '@tauri-apps/cli'; import './web/a.ts';")).toBe(0);
  });

  test('로그인 정보와 개인 설정 파일을 Git이 무시한다', async () => {
    const paths = ['a/auth.json', 'a/.credentials.json', '.claude/settings.local.json'];
    const { stdout } = await exec('git', ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', ...paths], { cwd: repo });
    expect(stdout.trim().split('\n')).toEqual(paths);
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
