import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

/** 비밀번호와 코드는 화면에 되비치지 않는다. */
export async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) throw new Error('USAGE');
  // readline은 자기가 아는 질문만 다시 그린다. 따로 쓴 질문은 지워진다.
  if (hidden) process.stdout.write(question);
  // 숨기지 않을 때는 터미널을 바로 넘겨야 readline이 폭을 알고 긴 질문을 줄에 맞게 다시 그린다.
  const output = hidden ? new Writable({ write: (_chunk, _encoding, done) => done() }) : process.stdout;
  const line = createInterface({ input: process.stdin, output, terminal: true });
  line.on('SIGINT', () => process.exit(130));
  try {
    return (await line.question(hidden ? '' : question)).trim();
  } finally {
    line.close();
    if (hidden) process.stdout.write('\n');
  }
}
