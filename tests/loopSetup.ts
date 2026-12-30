import { realpath, rm } from 'node:fs/promises';
import { delimiter, dirname } from 'node:path';
import type { Provider } from '@iaser/contract';
import { addCheckSet, addFolder, claudeConnector, codexConnector, loginAccount, saveAccount, type Connector } from '@iaser/runner';
import { copyExample } from '@iaser/testkit';
import { expect } from 'vitest';
import { claudeLogin, codexLogin, fakeClients } from './fakeClients.ts';

// 순환 시험이 함께 쓰는 등록부, 작업 사본과 검사 목록. 공급자는 가짜 클라이언트다.

/** 재현 명령이자 필수 검사. 메모.txt를 만들면 통과한다. */
const CHECKS = [['/bin/sh', '-c', '[ -f 메모.txt ]']];
export const FIX = { sh: 'echo 1 > 메모.txt' };

export async function loopSetup() {
  const fake = await fakeClients();
  fake.env.PATH = `${fake.env.PATH}${delimiter}${process.env.PATH}`;
  const examples: Awaited<ReturnType<typeof copyExample>>[] = [];
  // 가짜 클라이언트는 node 스크립트라, 전용 폴더만 여는 검토 격리에서는 node를 더 열어야 돈다.
  const nodeDir = dirname(dirname(process.execPath));
  const open = (connector: Connector): Connector => ({
    ...connector, start: (run) => connector.start(run.mode === 'readonly' ? { ...run, tools: [nodeDir, '/usr/bin/env'] } : run),
  });
  return {
    fake,
    connectors: { codex: open(codexConnector(fake.root, fake.env)), claude: open(claudeConnector(fake.root, fake.env)) },
    checkSetRef: await addCheckSet(fake.root, CHECKS),
    account: async (id: string, provider: Provider) => {
      await saveAccount(fake.root, { id, provider, alias: provider });
      const name = `p${id.slice(0, 8)}`;
      await fake.choose(id, provider === 'codex' ? codexLogin(name) : claudeLogin(name));
      expect(await loginAccount(fake.root, id, () => Promise.resolve(true), fake.env)).toBe('connected');
      await fake.plan(id, FIX);
    },
    folder: async () => {
      const example = await copyExample();
      examples.push(example);
      const workspace = await realpath(example.workspace);
      return { ...await addFolder(fake.root, workspace), base: example.base };
    },
    remove: async () => {
      await rm(fake.root, { recursive: true, force: true, maxRetries: 5 });
      for (const example of examples) await example.remove();
    },
  };
}
