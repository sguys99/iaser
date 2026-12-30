#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Provider } from '@iaser/contract';
import { accountIds, checkAccount, listAccounts, loginAccount, pinnedSubject, privateDir } from './accounts.ts';
import { addCheckSet, checkSets } from './checks.ts';
import { installClient } from './clients.ts';
import { holdRunner, poke, runDaemon } from './daemon.ts';
import { install, uninstall } from './launchd.ts';
import { ask } from './prompt.ts';
import { addFolder, headCommit, listFolders, removeFolder, type Folder } from './scope.ts';
import { keychain, noteText, register, STATUS_TEXT, type Config } from './server.ts';
import { workspaceVersion } from './version.ts';

const HELP = `사용법  pnpm --silent runner <명령>

  register <서버 주소> <공개 키>  등록 코드를 띄우고 이 Mac을 등록합니다
  accounts                        계정마다 로그인 주체를 확인합니다
  login <별칭 또는 계정 ID>       공식 클라이언트로 로그인하거나 다시 로그인합니다
  folder add <경로> [도구 폴더…]  Git 저장소를 작업 폴더로 등록하고 참조(scopeRef)를 만듭니다. 경로는 모두 절대 경로입니다
  folder list                     등록한 폴더와 지금 버전(baseVersion)을 봅니다
  folder remove <scopeRef>        등록을 지웁니다. 파일은 그대로 둡니다
  checks add <JSON 배열>          필수 검사 목록을 등록하고 참조(checkSetRef)를 만듭니다. 첫 번째가 오류 재현 명령입니다
  checks list                     등록한 검사 목록을 봅니다
  run                             실행기를 이 터미널에서 띄웁니다
  install, uninstall              로그인할 때 실행기를 자동으로 띄우거나 그만둡니다
`;

const ERRORS: Record<string, string> = {
  ALREADY_REGISTERED: '이미 등록한 Mac입니다. 다시 등록하려면 브라우저에서 이 Mac을 먼저 해제하세요.',
  REGISTRATION_UNCONFIRMED: '이 Mac의 기존 등록이 살아 있는지 확인하지 못해 아무것도 바꾸지 않았습니다. 네트워크와 공개 키를 확인하고 다시 하세요. 서버를 없앴다면 README의 ‘등록을 확인하지 못할 때’를 보세요.',
  CANCELLED: '등록하지 않았습니다. 기존 계정은 그대로입니다.',
  ALREADY_RUNNING: '실행기가 이미 떠 있습니다.',
  LOGIN_FAILED: '이메일이나 비밀번호가 맞지 않습니다.',
  CODE_FAILED: '인증 앱 코드가 맞지 않습니다.',
  FACTOR_NOT_TRUSTED: '이 인증 앱으로는 기기를 등록할 수 없습니다. 브라우저에서 등록한 인증 앱의 코드를 쓰세요.',
  PAIRING_INVALID: '등록 코드의 유효 시간이 지났거나 다른 iaser 계정이 승인했습니다. 다시 실행하세요.',
  TOO_MANY_ATTEMPTS: '요청이 많습니다. 10분 뒤에 다시 하세요.',
  OFFLINE: '서버에 연결하지 못했습니다.',
  SERVER_FAILED: '서버가 요청을 처리하지 못했습니다.',
  KEYCHAIN_FAILED: '키체인에 접근하지 못했습니다. 키체인 잠금을 풀고 다시 하세요.',
  STILL_RUNNING: '실행기가 아직 끝나지 않았습니다. 잠시 뒤에 다시 하세요.',
  FOLDER_NOT_PRIVATE: '~/.iaser 안의 폴더가 링크이거나, 다른 사용자가 만들었거나 바꿀 수 있습니다. 확인한 뒤 다시 하세요.',
  NOT_REGISTERED: '등록하지 않은 Mac입니다. register를 먼저 실행하세요.',
  FOLDER_REFUSED: '등록하지 않았습니다. Git 저장소의 최상위 폴더를 절대 경로로 넣으세요. 홈, 데스크탑·문서 같은 기본 폴더, ~/.iaser와 이름에 괄호나 *가 든 폴더는 등록하지 않습니다.',
  FOLDER_NOT_FOUND: '등록하지 않은 참조입니다. folder list로 확인하세요.',
  CHECKS_INVALID: `검사 목록의 형식이 다릅니다. 명령마다 인수 배열로 적습니다. 예: '[["pnpm","test"],["pnpm","run","typecheck"]]'`,
  FILE_BROKEN: '~/.iaser의 folders.json이나 check-sets.json이 깨졌습니다. 확인하고 고친 뒤 다시 하세요.',
  ACCOUNT_NOT_FOUND: '이 Mac에 그 계정이 없습니다. 브라우저에서 추가했다면 실행기를 띄운 뒤 다시 하세요.',
  ACCOUNT_BUSY: '이 계정으로 실행하거나 로그인하는 중입니다. 끝난 뒤 다시 하세요.',
  ALIAS_NOT_UNIQUE: '별칭이 같은 계정이 여럿입니다. accounts에 나온 계정 ID를 쓰세요.',
  NOT_SENT: '공식 클라이언트를 받지 못했거나 iaser가 확인한 배포본과 다릅니다. 네트워크와 디스크 여유 공간을 확인하고 다시 하세요.',
  USAGE: HELP,
};

const say = (line: string) => console.log(line);
const root = join(homedir(), '.iaser');
/** 전용 클라이언트가 없으면 알리고 바로 받는다. */
const prepare = (provider: Provider) =>
  installClient(root, provider, undefined, () => say(`iaser 전용 ${provider}를 받습니다. 약 150MB이며 처음이거나 확인한 버전이 바뀌었을 때만 받습니다.`));

async function readConfig(): Promise<Config | undefined> {
  try {
    return JSON.parse(await readFile(join(root, 'config.json'), 'utf8')) as Config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 공개 키만 받는다. 관리자 키를 잘못 넣으면 거부한다. */
const validServer = (url = '', key = '') =>
  URL.canParse(url) && (new URL(url).protocol === 'https:' || new URL(url).hostname === '127.0.0.1') && key.startsWith('sb_publishable_');

async function main([command, ...args]: string[]): Promise<number> {
  if (command === 'register' && args.length === 2 && validServer(...args)) {
    const held = await holdRunner(root);
    try {
      const previous = await readConfig();
      const { deviceId } = await register(root, { url: args[0]!, key: args[1]! }, keychain(), { ask, askSecret: (question) => ask(question, true), say }, previous);
      say(`${deviceId === previous?.deviceId ? '등록은 그대로 두고 공개 키만 바꿨습니다' : '이 Mac을 등록했습니다'}. install로 실행기를 띄우세요.`);
    } finally {
      held.close();
    }
  } else if (command === 'accounts' && args.length === 0) {
    const accounts = await listAccounts(root);
    const ids = await accountIds(root);
    if (ids.length === 0) say('이 Mac에 계정이 없습니다.');
    const prepared = new Set<Provider>();
    for (const id of ids) {
      const account = accounts.find((each) => each.id === id);
      // 로그인한 적이 없는 계정은 클라이언트 없이도 상태를 안다.
      if (account && !account.released && !prepared.has(account.provider) && await pinnedSubject(root, id)) {
        prepared.add(account.provider);
        await prepare(account.provider).catch(({ message }: Error) => say(ERRORS[message] ?? ERRORS.NOT_SENT!));
      }
      const [status, login] = account?.released ? [STATUS_TEXT.released] : await checkAccount(root, id).then(
        (checked) => [STATUS_TEXT[checked.status] + noteText(checked.note), checked.login],
        ({ message }: Error) => [message === 'FOLDER_NOT_PRIVATE' ? ERRORS[message] : message === 'NOT_SENT' ? '전용 클라이언트가 없어 확인하지 못함' : STATUS_TEXT.unconfirmed],
      );
      say([account?.alias, account?.provider, login, status, id].filter(Boolean).join('  '));
    }
  } else if (command === 'login' && args.length === 1) {
    const found = (await listAccounts(root)).filter(({ id, alias, released }) => !released && (id === args[0] || alias === args[0]));
    if (found.length !== 1) throw new Error(found.length ? 'ALIAS_NOT_UNIQUE' : 'ACCOUNT_NOT_FOUND');
    const { id, alias, provider } = found[0]!;
    await prepare(provider);
    const result = await loginAccount(root, id, async (email) =>
      /^y(es)?$/i.test(await ask(`${alias} 계정을 ${email}로 고정할까요? 나중에 바꿀 수 없습니다. [y/N] `)));
    await poke(root);
    if (result === 'cancelled') say('로그인을 마치지 않았습니다.');
    else if (result === 'duplicate') say('다른 계정에 이미 연결한 로그인입니다. 다른 계정으로 로그인하세요.');
    else say(`${alias}: ${STATUS_TEXT[result]}${result === 'connected' ? noteText(await checkAccount(root, id).then(({ note }) => note, () => undefined)) : ''}`);
    return result === 'connected' ? 0 : 1;
  } else if (command === 'folder' && args[0] === 'add' && args[1]) {
    const { scopeRef, workspace, tools } = await addFolder(root, args[1], args.slice(2));
    say(`등록했습니다. scopeRef ${scopeRef}`);
    say(`폴더  ${workspace}`);
    for (const tool of tools) say(`읽기만 허용  ${tool}`);
    say('아직 신뢰한 것이 아닙니다. 브라우저에서 프로젝트의 폴더에 이 scopeRef를 ‘신뢰함’으로 등록해야 그 프로젝트에서 실행합니다. 신뢰는 프로젝트와 scopeRef마다 따로 정합니다. 경로는 서버로 보내지 않습니다.');
  } else if (command === 'folder' && args[0] === 'list' && args.length === 1) {
    const folders = Object.entries(await listFolders(root)) as [string, Folder][];
    if (folders.length === 0) say('등록한 폴더가 없습니다.');
    for (const [scopeRef, { workspace, tools }] of folders) {
      const version = await headCommit(workspace).then((base) => workspaceVersion(workspace, base)).catch(() => '버전을 만들지 못함');
      say([scopeRef, workspace, version, ...(tools.length > 0 ? [`도구 ${tools.join(' ')}`] : [])].join('  '));
    }
  } else if (command === 'folder' && args[0] === 'remove' && args.length === 2) {
    await removeFolder(root, args[1]!);
    say('등록을 지웠습니다. 이 참조로는 더 실행하지 않습니다.');
  } else if (command === 'checks' && args[0] === 'add' && args.length === 2) {
    const value = await Promise.resolve(args[1]!).then(JSON.parse).catch(() => undefined) as unknown;
    say(`등록했습니다. checkSetRef ${await addCheckSet(root, value)}`);
  } else if (command === 'checks' && args[0] === 'list' && args.length === 1) {
    const sets = Object.entries(await checkSets(root));
    if (sets.length === 0) say('등록한 검사 목록이 없습니다.');
    for (const [ref, set] of sets) say(`${ref}  ${JSON.stringify(set)}`);
  } else if (command === 'run' && args.length === 0) {
    const config = await readConfig();
    if (!config) throw new Error('NOT_REGISTERED');
    // 갱신 중이던 토큰을 저장하고 끝낸다. 신호를 한 번 더 받으면 바로 끝난다.
    const stop = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => stop.abort());
    const result = await runDaemon({ root, config, store: keychain(), signal: stop.signal, log: (line) => say(`${new Date().toISOString()} ${line}`) });
    // 0이면 launchd가 다시 띄우지 않는다. 등록이 끝났을 때만 0이다.
    return result === 'ended' ? 0 : 143;
  } else if (command === 'install' && args.length === 0) {
    if (!(await readConfig())) throw new Error('NOT_REGISTERED');
    await install(await privateDir(root), fileURLToPath(import.meta.url));
    say('실행기를 띄웠습니다. 기록은 ~/.iaser/runner.log에 있습니다.');
  } else if (command === 'uninstall' && args.length === 0) {
    await uninstall();
    say('실행기를 멈추고 자동 실행을 껐습니다.');
  } else {
    throw new Error('USAGE');
  }
  return 0;
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (error) {
  // 정한 코드가 아닌 오류에는 경로나 토큰이 섞일 수 있어 종류만 알린다.
  const { message, code } = error as NodeJS.ErrnoException;
  console.error(ERRORS[message] ?? `처리하지 못했습니다(${code ?? 'UNKNOWN'}).`);
  process.exit(message === 'USAGE' ? 2 : 1);
}
