export type LogoOptions = {
  env: NodeJS.ProcessEnv;
  /** 표준 출력과 표준 오류가 모두 터미널인가. */
  tty: boolean;
  color: boolean;
  ascii: boolean;
  version?: string;
};

/**
 * 로고 줄(DESIGN.md ‘CLI’). 파이프·리디렉션이면 빈 문자열.
 * shortcut: 바탕색은 COLORFGBG로만 판정하고 모르면 무색판을 쓴다. OSC 11 조회는 K01에서 실제 터미널로 확인하며 넣는다.
 */
export function logoLine({ env, tty, color, ascii, version }: LogoOptions): string {
  if (!tty) return '';
  if (env.TERM === 'dumb') return 'iaser\n';
  const suffix = version ? ` ${version}` : '';
  // 리눅스 콘솔에는 ▞가 없을 수 있다(cli.txt 4항).
  if (ascii || env.TERM === 'linux') return `iaser${suffix}\n`;

  const dark = /(^|;)([0-6]|8)$/.test(env.COLORFGBG ?? '');
  const citron = /^(truecolor|24bit)$/.test(env.COLORTERM ?? '')
    ? '38;2;220;224;74'
    : env.TERM?.includes('256color')
      ? '38;5;185'
      : undefined;
  if (!color || env.NO_COLOR !== undefined || !dark || !citron) return `▞ iaser${suffix}\n`;
  return `\x1b[${citron}m▞\x1b[0m \x1b[1miaser\x1b[0m${suffix && `\x1b[2m${suffix}\x1b[0m`}\n`;
}
