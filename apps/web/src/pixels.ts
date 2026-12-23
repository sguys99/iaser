/** 등록 코드에 쓰는 글자(supabase/migrations의 c_alphabet)의 5×7 화소. 한 줄이 16진수 하나다. */
export const FONT: Record<string, string> = {
  A: '0e/11/11/1f/11/11/11', B: '1e/11/11/1e/11/11/1e', C: '0e/11/10/10/10/11/0e', D: '1e/11/11/11/11/11/1e',
  E: '1f/10/10/1e/10/10/1f', F: '1f/10/10/1e/10/10/10', G: '0e/11/10/17/11/11/0f', H: '11/11/11/1f/11/11/11',
  J: '07/02/02/02/02/12/0c', K: '11/12/14/18/14/12/11', L: '10/10/10/10/10/10/1f', M: '11/1b/15/15/11/11/11',
  N: '11/11/19/15/13/11/11', P: '1e/11/11/1e/10/10/10', Q: '0e/11/11/11/15/12/0d', R: '1e/11/11/1e/14/12/11',
  S: '0f/10/10/0e/01/01/1e', T: '1f/04/04/04/04/04/04', U: '11/11/11/11/11/11/0e', V: '11/11/11/11/11/0a/04',
  W: '11/11/11/15/15/15/0a', X: '11/11/0a/04/0a/11/11', Y: '11/11/11/0a/04/04/04', Z: '1f/01/02/04/08/10/1f',
  2: '0e/11/01/02/04/08/1f', 3: '1f/02/04/02/01/11/0e', 4: '02/06/0a/12/1f/02/02', 5: '1f/10/1e/01/01/11/0e',
  6: '06/08/10/1e/11/11/0e', 7: '1f/01/02/04/08/08/08', 8: '0e/11/11/0e/11/11/0e', 9: '0e/11/11/0f/01/02/0c',
};

const CHECK = ['.........##', '........##.', '.......##..', '##....##...', '.##..##....', '..####.....', '...##......'];
const CROSS = ['##.....##', '.##...##.', '..##.##..', '...###...', '..##.##..', '.##...##.', '##.....##'];
const PLUS = ['..##..', '..##..', '######', '######', '..##..', '..##..'];
const DIAMOND = ['....#....', '...###...', '..#####..', '.#######.', '#########', '.#######.', '..#####..', '...###...', '....#....'];

/** 화소의 밝기. 0은 꺼진 칸이다. */
const OUTLINE = 1; // 꺼진 기기
const DIM = 2; // 등록만 확인한 기기
const LIT = 3;
const NOW = 4; // 사람이 지금 할 곳. 한 장면에 한 군데만 켠다.
const BODY = 5;
const CUT = 6;
const COLORS = ['--hollow', '--line-plate', '--text-3', '--text', '--live', '--line', '--danger'];

/** on 이어짐, wait 지금 이을 구간, off 아직 없거나 모름, cut 끊을 구간, lost 끊긴 구간 */
export type Link = 'on' | 'wait' | 'off' | 'cut' | 'lost';
export interface Machine {
  kind: 'web' | 'server' | 'mac' | 'mobile';
  /** 꺼짐, 등록만 확인함, 켜짐 */
  level: 1 | 2 | 3;
  show?: 'form' | 'check' | 'code' | 'plus' | 'diamond';
  /** 네 번째 자리에 놓는 작은 브라우저나 Mac */
  small?: boolean;
  /** 다음 기기까지의 선 */
  to?: Link;
}

/** 기기 수에 따른 가운데 위치(%). 이름표도 같은 자리에 놓는다. */
export const spots = (count: number, phone: boolean, qr = false) =>
  phone ? (count < 3 ? [25, 76] : [14, 50, 86])
  : qr ? [15, 85]
  : count < 3 ? [28, 72] : count === 3 ? [21, 50, 79] : [13, 39, 68, 90];

/**
 * 화소 벽을 그린다. 칸마다 화소 하나다. 벽은 라이트에서도 어두운 계기라 테마가 바뀌어도 색이 같다.
 * fresh는 방금 이어진 선의 번호, k는 그 선을 켠 정도(0~1)다.
 */
export function draw(canvas: HTMLCanvasElement, scene: { machines?: Machine[]; code?: string }, fresh: number[], k: number) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const phone = width < 768;
  const cell = phone ? 5 : Math.max(4, Math.min(8, Math.floor(width / 170), Math.floor(height / 62)));
  const dot = cell - (cell > 5 ? 2 : 1);
  const columns = Math.floor(width / cell);
  const rows = Math.ceil(height / cell);
  const left = Math.round((width - columns * cell) / 2);
  const mid = Math.round(rows * 0.477);

  const cells = new Uint8Array(columns * rows);
  const alpha = new Map<number, number>();
  const on = (x: number, y: number, level: number, a?: number) => {
    if (x < 0 || y < 0 || x >= columns || y >= rows) return;
    cells[y * columns + x] = level;
    if (a) alpha.set(y * columns + x, a);
  };
  const fill = (x: number, y: number, w: number, h: number, level: number) => {
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) on(x + i, y + j, level);
  };
  const body = (x: number, y: number, w: number, h: number, level: number) => {
    if (level > OUTLINE) fill(x + 1, y + 1, w - 2, h - 2, BODY);
    fill(x + 1, y, w - 2, 1, level);
    fill(x + 1, y + h - 1, w - 2, 1, level);
    fill(x, y + 1, 1, h - 2, level);
    fill(x + w - 1, y + 1, 1, h - 2, level);
  };
  const art = (shape: string[], x: number, y: number, level: number) =>
    shape.forEach((row, j) => [...row].forEach((c, i) => c === '#' && on(x + i, y + j, level)));
  const half = (n: number) => (phone ? Math.round(n / 2) : n);

  /** 기기를 그리고 [왼쪽 끝, 오른쪽 끝]을 돌려준다. narrow는 휴대폰에 세 대를 놓을 때다. */
  const machine = ({ kind, level, show, small }: Machine, center: number, narrow: boolean): [number, number] => {
    const start = (w: number) => center - w / 2;
    if (kind === 'server') {
      const w = phone ? (narrow ? 12 : 18) : 30;
      const unit = phone ? 5 : 9;
      const x = start(w);
      for (let i = 0; i < 3; i++) {
        const y = mid - (phone ? 9 : 16) + i * (unit + (phone ? 1 : 2));
        body(x, y, w, unit, level);
        fill(x + half(4), y + half(3), half(2), half(3) - (phone ? 1 : 0), level);
        for (let n = 0; n < (phone ? 4 : 6); n++) fill(x + w - half(4) - 1 - n * 2, y + half(3), 1, phone ? 1 : 3, level > OUTLINE ? DIM : level);
      }
      return [x, x + w];
    }
    if (kind === 'mobile') {
      const [w, h] = phone ? [12, 20] : [18, 30];
      const x = start(w);
      const y = mid - h / 2;
      const top = y + half(9) + (phone ? 1 : 0);
      body(x, y, w, h, level);
      fill(center - half(3), y + h - (phone ? 2 : 3), half(6), 1, level);
      if (show === 'code') for (let i = 0; i < 6; i++) fill(x + half(2) + i * 2 + (i > 2 && !phone ? 2 : 0), top + 2, 1, half(4), LIT);
      if (show === 'plus') art(PLUS, center - 3, top, DIM);
      if (show === 'diamond') art(DIAMOND, center - (phone ? 5 : 4), top - 1, NOW);
      return [x, x + w];
    }
    const w = small ? 18 : phone ? (narrow ? 14 : 24) : 38;
    const x = start(w);
    if (kind === 'mac') {
      const h = small ? 12 : phone ? 15 : 25;
      const y = mid - (small ? 7 : phone ? 9 : 15);
      const base = phone ? 1 : 3;
      body(x, y, w, h, level);
      fill(x - base - 1, y + h + 1, w + 2 * base + 2, half(2), level);
      fill(x - base, y + h + 1 + half(2), w + 2 * base, 1, level > OUTLINE ? DIM : level);
      if (show === 'form') for (const row of [7, 14]) fill(x + half(9), y + half(row), w - 2 * half(9), half(4), DIM);
      return [x - base - 1, x + w + base + 1];
    }
    const h = small ? 16 : phone ? 18 : 30;
    const y = mid - h / 2;
    const bar = phone ? 3 : small ? 4 : 5;
    body(x, y, w, h, level);
    fill(x + 1, y + bar, w - 2, 1, level);
    for (let i = 0; i < 3; i++) on(x + 2 + i * 2, y + (small ? 1 : 2), level);
    if (show === 'form') for (const row of [11, 17, 23]) fill(x + half(9), y + half(row), w - 2 * half(9), half(4), row === 23 ? LIT : DIM);
    if (show === 'check') art(CHECK, center - 6, y + bar + (phone ? 4 : 9), LIT);
    return [x, x + w];
  };

  const link = (from: number, to: number, kind: Link, lit: number) => {
    const gap = phone ? 1 : 3;
    const x = from + gap;
    const length = to - gap - x;
    const center = x + Math.floor(length / 2);
    for (let i = 0; i < length; i++) {
      const part = i / length;
      if (kind === 'off') {
        if (i % 3 === 1) on(x + i, mid, DIM);
        continue;
      }
      // 끊을 곳과 끊긴 곳은 표식 둘레를 비운다.
      if (kind === 'on' ? part > lit : kind !== 'wait' && Math.abs(x + i - center) <= (phone ? 3 : 7)) continue;
      const level = kind === 'wait' ? NOW : kind === 'lost' && part > 0.5 ? OUTLINE : LIT;
      for (let j = -1; j <= (phone ? 0 : 1); j++) on(x + i, mid + j, level, kind === 'wait' ? Math.max(0.14, 1 - part) : undefined);
    }
    if (kind === 'cut') art(CROSS, center - 4, mid - 3, CUT);
    if (kind === 'lost') art(DIAMOND, center - 4, mid - 4, NOW);
  };

  const { machines = [], code } = scene;
  if (code !== undefined) {
    const size = phone ? 2 : 3;
    const w = 5 * size;
    const step = w + (phone ? 5 : 3);
    const row = 4 * step - (step - w);
    const group = (from: number, x: number, y: number) => {
      for (let i = from; i < from + 4; i++, x += step) {
        const glyph = FONT[code[i] ?? ''];
        // 등록 코드에 없는 글자를 넣은 자리는 붉은 밑줄로 남긴다.
        if (!glyph) fill(x, y + 6 * size, w, size, code[i] ? CUT : i === code.length ? NOW : OUTLINE);
        else glyph.split('/').forEach((line, j) => {
          for (let bit = 0; bit < 5; bit++) if ((parseInt(line, 16) >> (4 - bit)) & 1) fill(x + bit * size, y + j * size, size, size, LIT);
        });
      }
    };
    if (phone) {
      const x = Math.round((columns - row) / 2);
      group(0, x, 14);
      group(4, x, 33);
    } else {
      const x = Math.round((columns - row * 2 - 15) / 2);
      group(0, x, mid - 9);
      fill(x + row + 5, mid, 5, 3, DIM);
      group(4, x + row + 15, mid - 9);
    }
  } else {
    // QR 코드는 화소가 아니라 이미지다. 벽 가운데의 실제 크기를 재서 양옆 선을 거기까지만 긋는다.
    const qr = (canvas.parentElement?.querySelector<HTMLElement>('.qr')?.offsetWidth ?? 0) / 2 / cell;
    const at = spots(machines.length, phone, qr > 0);
    if (!(phone && qr)) {
      const edges = machines.map((one, i) => machine(one, Math.round((columns * at[i]!) / 100), machines.length > 2));
      machines.forEach(({ to }, i) => {
        const next = edges[i + 1];
        if (!to || !next) return;
        const lit = fresh.includes(i) ? k : 1;
        const [from, until] = [edges[i]![1], next[0]];
        if (!qr) return link(from, until, to, lit);
        link(from, Math.round(columns / 2 - qr), 'on', lit);
        link(Math.round(columns / 2 + qr), until, to, 1);
      });
    }
  }

  const ratio = Math.max(2, devicePixelRatio);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const g = canvas.getContext('2d')!;
  const css = getComputedStyle(canvas);
  const colors = COLORS.map((name) => css.getPropertyValue(name).trim());
  g.scale(ratio, ratio);
  cells.forEach((level, i) => {
    const size = level ? dot : 2;
    const inset = (cell - size) / 2;
    g.globalAlpha = level ? (alpha.get(i) ?? 1) : 0.6;
    g.fillStyle = colors[level]!;
    g.fillRect(left + (i % columns) * cell + inset, Math.floor(i / columns) * cell + inset, size, size);
  });
}
