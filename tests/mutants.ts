import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { exec, sql } from './supabase.ts';

// 시험의 검출력을 보는 도구. 임시 DB의 방어를 하나씩 깨고 그 방어를 맡은 시험이 실패하는지 본다.

/** [깬 방어, 실패해야 하는 시험, 함수, 지울 글, 대신 넣을 글] */
export type Mutant = [string, string, string, string, string];

/** 깨진 DB에서 시험을 따로 돌리고, 맡은 시험만 실패했는지 본 뒤 되돌린다. */
export const expectCaught = async (file: string, name: string, title: string, damage: () => Promise<unknown>, restore: () => Promise<unknown>) => {
  const report = join(tmpdir(), `mutant-${randomUUID()}.json`);
  try {
    await damage();
    await exec('pnpm', ['exec', 'vitest', 'run', `tests/${file}.test.ts`, '-t', title, '--reporter=json', `--outputFile=${report}`], {
      cwd: fileURLToPath(new URL('../', import.meta.url)), env: { ...process.env, MUTANT: '1' },
    }).catch(() => undefined);
    const { testResults } = JSON.parse(await readFile(report, 'utf8')) as {
      testResults: { assertionResults: { title: string; status: string; failureMessages: string[] }[] }[];
    };
    const failed = testResults.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => status === 'failed');
    expect(failed.map((result) => result.title), name).toEqual([expect.stringContaining(title)]);
    // 맡은 확인에서 실패했는지 CI 기록에서 볼 수 있게 첫 줄과 위치를 남긴다.
    const lines = failed[0]!.failureMessages[0]!.split('\n');
    console.info(`${name}: ${lines[0]!.slice(0, 200)} ${lines.findLast((line) => line.includes(`${file}.test.ts`))?.match(/:\d+:\d+/)?.[0]}`);
  } finally {
    await restore();
    await rm(report, { force: true });
  }
};

export const expectFunctionCaught = async (file: string, ...[name, title, target, from, to]: Mutant) => {
  const original = await sql(`select pg_get_functiondef(p.oid) from pg_proc p
    where p.proname = '${target}' and p.pronamespace in ('public'::regnamespace, 'private'::regnamespace)`);
  expect(original.includes(from), `${target}에 깰 곳이 있다`).toBe(true);
  await expectCaught(file, name, title, () => sql(original.replaceAll(from, () => to)), () => sql(original));
};
