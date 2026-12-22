import { parseArgs } from 'node:util';
import manifest from '../package.json' with { type: 'json' };
import { logoLine } from './logo.ts';

const HELP = `  사용법  iaser [옵션]

  옵션           하는 일
  --color=never  색을 끕니다. NO_COLOR도 같습니다
  --ascii        폭이 모호한 표식을 뺍니다
  --version      버전
  -h, --help     이 도움말

  종료 코드  0 성공, 2 사용법 오류
`;

export type Output = { stdout: string; stderr: string; exitCode: number };

export function run(args: string[], env: NodeJS.ProcessEnv, tty: boolean): Output {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean' },
        ascii: { type: 'boolean', default: false },
        color: { type: 'string' },
      },
    }));
    if (values.color !== undefined && values.color !== 'never') throw new Error('color');
  } catch {
    return {
      stdout: '',
      stderr: '알 수 없는 명령이나 옵션입니다. iaser --help로 사용법을 확인하세요.\n',
      exitCode: 2,
    };
  }
  const logo = { env, tty, color: values.color !== 'never', ascii: values.ascii };
  if (values.version && !values.help) {
    // 표준 출력의 버전과 겹쳐 보이지 않게 로고 줄에서는 버전을 뺀다.
    return { stdout: `${manifest.version}\n`, stderr: logoLine(logo), exitCode: 0 };
  }
  return { stdout: HELP, stderr: logoLine({ ...logo, version: manifest.version }), exitCode: 0 };
}
