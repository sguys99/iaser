import { useState, type ClipboardEvent, type ComponentProps, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import horizontal from '../../../design/assets/logo/iaser-horizontal.svg?raw';
import symbol from '../../../design/assets/logo/iaser-symbol-small.svg?raw';
import { faultCode, type Step } from './server.ts';

/** 지금 단계를 다시 정한다. work를 주지 않으면 서버에 물어본 결과로 정한다. */
export type Go = (work?: () => Promise<Step>) => Promise<void>;

// 24px 이하에는 작은 판 심볼을 쓴다. design/system/logo.js처럼 워드마크를 16 밀어 표준판과 간격을 맞춘다.
const logo = symbol
  .replace('viewBox="0 0 256 256"', 'viewBox="0 0 844 256"')
  .replace('</svg>', `<g transform="translate(16 0)">${/<path class="logo-word".*?\/>/.exec(horizontal)![0]}</g></svg>`);

/** 인라인으로 넣어야 테마에 따라 로고 색이 바뀐다. */
export const Logo = () => <span className="logo" dangerouslySetInnerHTML={{ __html: logo }} />;

export const Mark = ({ as }: { as: 'wait' | 'run' | 'act' | 'done' | 'fail' }) => (
  <span className={`mk mk-${as}`} aria-hidden="true" />
);

// design/system/icons.js의 같은 이름 도형.
const ICONS = {
  mac: <><rect x="2.5" y="3" width="11" height="7.5" rx="1.2" /><path d="M1 13h14" /></>,
  phone: <><rect x="4.5" y="1.5" width="7" height="13" rx="1.6" /><path d="M7 12.2h2" /></>,
  lock: <><rect x="3.5" y="7" width="9" height="7" rx="1.4" /><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" /></>,
  block: <><circle cx="8" cy="8" r="5.5" /><path d="M4.2 11.8l7.6-7.6" /></>,
  link: <path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1" />,
};
export const Icon = ({ name }: { name: keyof typeof ICONS }) => (
  <span className="icon" aria-hidden="true">
    <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      {ICONS[name]}
    </svg>
  </span>
);

const MESSAGES: Record<string, string> = {
  OFFLINE: '서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.',
  TOO_MANY_ATTEMPTS: '틀린 코드를 여러 번 입력해 잠시 막혔습니다. 10분 뒤에 다시 입력하세요.',
  invalid_credentials: '이메일이나 비밀번호가 맞지 않습니다. 확인하고 다시 입력하세요.',
  email_not_confirmed: '이메일 확인을 마치지 않은 계정입니다. Supabase 대시보드에서 확인 상태를 바꾸세요.',
  mfa_verification_failed: '코드가 맞지 않습니다. 인증 앱에서 지금 보이는 코드를 다시 입력하세요.',
  over_request_rate_limit: '요청이 많아 잠시 막혔습니다. 몇 분 뒤에 다시 시도하세요.',
};
export const messageOf = (code: string) => MESSAGES[code] ?? `처리하지 못했습니다(${code}). 잠시 뒤 다시 시도하세요.`;

export const ErrorLine = ({ id, children }: { id?: string; children: ReactNode }) => (
  <p className="err" role="alert" id={id}><Mark as="fail" /><span>{children}</span></p>
);

/** 단추 하나의 동작. 두 번 누르면 한 번만 보내고, 서버가 로그인을 받지 않으면 단계를 다시 정한다. */
export function useAction(go: Go) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (reason) {
      if (faultCode(reason) === 'SESSION') await go();
      else setError(faultCode(reason));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}

/** 누르면 서버의 답을 기다리는 단추. 기다리는 동안 진행 중임을 보이고 다시 눌러도 한 번만 보낸다. */
export function Button({ onPress, children, ...rest }: Omit<ComponentProps<'button'>, 'onClick'> & { onPress: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn"
      type="button"
      {...rest}
      aria-busy={busy}
      onClick={() => {
        if (busy) return;
        setBusy(true);
        void onPress().finally(() => setBusy(false));
      }}
    >
      {busy ? <><Mark as="run" />확인 중</> : children}
    </button>
  );
}

/** 주 단추. 보내는 동안에도 초점을 잃지 않도록 disabled를 쓰지 않는다. */
export const Submit = ({ busy, children }: { busy: boolean; children: ReactNode }) => (
  <button className="btn btn-primary" type="submit" aria-busy={busy}>
    {busy ? <><Mark as="run" />확인 중</> : children}
  </button>
);

export const onSubmit = (send: () => void) => (event: FormEvent) => {
  event.preventDefault();
  send();
};

/** 화면이 바뀌었을 때 첫 입력란이 없으면 제목이 초점을 받아 낭독기가 새 화면을 읽는다. */
export const focusOnMount = (element: HTMLElement | null) => element?.focus();

/** 6자리 코드. 한 칸에 여러 자리가 들어오면(붙여 넣기, 문자·인증 앱 자동 완성) 나머지 칸에 나눠 담는다. */
export function CodeForm({ legend, hint, go, onCode }: {
  legend: string;
  hint?: string;
  go: Go;
  /** 코드를 확인한다. 돌려준 글은 오류로 보인다. */
  onCode: (code: string) => Promise<string | void>;
}) {
  const [cells, setCells] = useState<string[]>(Array(6).fill(''));
  const [problem, setProblem] = useState('');
  const action = useAction(go);
  const message = problem || (action.error && messageOf(action.error));
  const wrong = message !== '' && action.error !== 'OFFLINE';

  const fill = (from: number, digits: string, target: HTMLInputElement) => {
    setProblem('');
    action.setError('');
    const start = digits.length >= 6 ? 0 : from;
    setCells(cells.map((cell, i) => (i === from && !digits ? '' : (digits[i - start] ?? cell))));
    if (digits) focusCell(target, Math.min(start + digits.length, 5));
  };
  const onKeyDown = (i: number) => (event: KeyboardEvent<HTMLInputElement>) => {
    const move = { ArrowLeft: -1, ArrowRight: 1, Backspace: cells[i] ? 0 : -1 }[event.key];
    if (!move) return;
    event.preventDefault();
    if (event.key === 'Backspace') setCells(cells.with(Math.max(i - 1, 0), ''));
    focusCell(event.currentTarget, i + move);
  };
  const onPaste = (i: number) => (event: ClipboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    const digits = event.clipboardData.getData('text').replace(/\D/g, '');
    if (digits) fill(i, digits, event.currentTarget);
  };

  return (
    <form
      className="auth-form"
      onSubmit={(event) => {
        event.preventDefault();
        const first = event.currentTarget.querySelector('input')!;
        const code = cells.join('');
        if (code.length < 6) {
          setProblem('6자리를 모두 입력하세요.');
          focusCell(first, cells.indexOf(''));
          return;
        }
        void action.run(async () => {
          try {
            setProblem((await onCode(code)) ?? '');
          } finally {
            focusCell(first, 0);
          }
        });
      }}
    >
      <fieldset className="otp-f" aria-describedby="code-note">
        <legend className="label">{legend}</legend>
        <div className="otp">
          {cells.map((cell, i) => (
            <input
              key={i}
              aria-label={`${i + 1}번째 숫자`}
              aria-invalid={wrong}
              autoComplete={i === 0 ? 'one-time-code' : 'off'}
              autoFocus={i === 0}
              inputMode="numeric"
              value={cell}
              onChange={(event) => {
                const digits = event.target.value.replace(/\D/g, '');
                // 채워진 칸에 한 자리를 더 치면 새 숫자로 바꾼다.
                fill(i, cell && digits.length === 2 ? digits.replace(cell, '') : digits, event.target);
              }}
              onFocus={(event) => event.target.select()}
              onKeyDown={onKeyDown(i)}
              onPaste={onPaste(i)}
            />
          ))}
        </div>
        {message ? <ErrorLine id="code-note">{message}</ErrorLine> : hint && <p className="hint" id="code-note">{hint}</p>}
      </fieldset>
      <Submit busy={action.busy}>확인</Submit>
    </form>
  );
}

const focusCell = (from: HTMLInputElement, index: number) =>
  from.closest('form')?.querySelectorAll<HTMLInputElement>('.otp input')[index]?.focus();

/** 12.22 14:10 */
export const When = ({ at }: { at: string | Date }) => {
  const local = new Date(at).toLocaleString('sv-SE');
  return <time className="num" dateTime={new Date(at).toISOString()}>{local.slice(5, 16).replace('-', '.')}</time>;
};
