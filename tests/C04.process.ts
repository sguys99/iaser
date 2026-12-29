import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { follow, measure, outliveTerminal, practice } from './C04.measure.ts';

// 신호 시험이 실제 프로세스로 띄우는 실측 도구. 정한 회차의 쓰기를 끝나지 않게 만든다.
//
//   node tests/C04.process.ts <회차> [재시작 뒤의 새 프로세스가 이어 쓸 폴더]

outliveTerminal();
const [round, made] = process.argv.slice(2);
const { fake, hooks } = await practice({ codex: ['kim'], claude: ['park', 'choi'] }, (line) => console.log(line), made);
const beforeStep = hooks.beforeStep!;
hooks.beforeStep = async (step, provider) => {
  await beforeStep(step, provider);
  if (step.round !== Number(round) || step.mode !== 'write') return;
  const turn = JSON.parse(await readFile(join(fake.home(step.accountId), 'turn.json'), 'utf8')) as object;
  // 클라이언트가 끝나도 스스로 끝나지 않는 자식을 하나 남긴다. 마지막 인수는 시험이 찾을 이름이다.
  const orphan = `'${process.execPath}' -e 'setInterval(() => {}, 1000)' '${join(fake.root, 'clients/orphan')}' </dev/null >/dev/null 2>&1 &`;
  await fake.plan(step.accountId, { ...turn, sh: orphan, hang: true });
};
if (!made) console.log(`폴더 ${fake.root}`);
process.exit(await follow(await measure(fake.root, fake.env, hooks), [fileURLToPath(import.meta.url), round!, fake.root]));
