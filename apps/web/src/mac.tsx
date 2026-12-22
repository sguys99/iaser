import { useState } from 'react';
import { Accounts, Frame } from './auth.tsx';
import { useDevices } from './devices.tsx';
import { active, approvePairing, checkPairing, type Device } from './server.ts';
import { ErrorLine, focusOnMount, Mark, messageOf, onSubmit, Submit, useAction, type Go } from './ui.tsx';

const USED = '코드가 맞지 않거나 이미 쓰였거나 유효 시간이 지났습니다. Mac에 지금 표시된 코드를 입력하세요.';

const LOST = '앞서 보낸 승인이 처리됐을 수 있습니다. Mac에서 로그인을 마치면 이 화면이 바뀝니다. 바뀌지 않으면 Mac에서 새 코드를 받아 입력하세요.';

export function MacSetup({ devices: initial, go }: { devices: Device[]; go: Go }) {
  // Mac을 한 번도 등록하지 않았으면 처음 연결이다.
  const first = initial.every((device) => device.kind !== 'mac');
  const { devices, offline } = useDevices(initial, go);
  const [stage, setStage] = useState<'code' | 'name' | 'wait'>('code');
  const [code, setCode] = useState('');
  const [name, setName] = useState('작업용 Mac');
  const [found, setFound] = useState({ runner_version: '', expires_at: '' });
  const [problem, setProblem] = useState('');
  const action = useAction(go);
  const message = problem || (action.error && messageOf(action.error));

  const added = active(devices, 'mac').find((mac) => initial.every(({ id }) => id !== mac.id));
  const home = async () => ({ name: 'devices', devices }) as const;
  const enter = (next: typeof stage, reason = '') => {
    setStage(next);
    setProblem(reason);
    action.setError('');
  };

  const check = () => {
    // 틀린 코드는 서버가 횟수를 세므로 자릿수가 다르면 보내지 않는다.
    if (code.replace(/[\s-]/g, '').length !== 8) return setProblem('Mac에 표시된 8자리 코드를 입력하세요.');
    setProblem('');
    void action.run(async () => {
      const pairing = await checkPairing(code);
      if (!pairing) return setProblem(USED);
      setFound(pairing);
      enter('name');
    });
  };
  const approve = () => {
    // DB의 label 형식과 같은 조건이다.
    // eslint-disable-next-line no-control-regex
    if (!name.trim() || [...name.trim()].length > 60 || /[/\\\x00-\x1f\x7f]/.test(name)) {
      return setProblem('이름은 1자에서 60자까지이고 빗금(/, \\)은 쓸 수 없습니다.');
    }
    // 로그인이 끝난 Mac의 이름은 같은 Mac을 다시 등록할 때 쓸 수 있어야 한다.
    if (active(devices, 'mac').some((mac) => mac.live && mac.name === name.trim())) return setProblem('이미 쓰는 이름입니다. 다른 이름을 정하세요.');
    setProblem('');
    // 답을 잃은 승인은 이미 코드를 썼을 수 있다.
    const lost = action.error === 'OFFLINE';
    void action.run(async () => ((await approvePairing(code, name.trim())) ? enter('wait') : enter('code', lost ? LOST : USED)));
  };

  if (added) return <Accounts first={first} mac={added.name} go={go} />;

  const at = { code: 0, name: 2, wait: 3 }[stage];
  const steps = [
    ['Mac에서 코드 받기', at === 0 ? '지금 할 일' : '완료'],
    [<>코드 확인{at > 0 && <> <code className="c">{code.toUpperCase()}</code></>}</>, at > 0 ? `macOS, 실행기 ${found.runner_version}` : '내 Mac의 코드인지 확인'],
    ['기기 이름 정하기', at === 2 ? '지금 할 일' : at > 2 ? name.trim() : '작업을 보낼 때 보일 이름'],
    ['연결 확인', at === 3 ? 'Mac을 기다리는 중' : 'Mac에서 로그인을 마치면 완료'],
  ] as const;

  return (
    <Frame stage={first && 3} wide>
      <ol className="vsteps" aria-label="Mac 등록 단계">
        {steps.map(([label, sub], i) => (
          <li key={i} data-s={i < at ? 'done' : undefined} aria-current={i === at ? 'step' : undefined}>
            <Mark as={i < at ? 'done' : i === at ? 'run' : 'wait'} /><span>{label}</span><span className="sub">{sub}</span>
          </li>
        ))}
      </ol>

      {stage === 'code' && (
        <form className="auth-form" onSubmit={onSubmit(check)}>
          <h1 className="t-title-s">Mac에 표시된 코드 입력</h1>
          {/* C01에서 실행기가 코드를 띄우면 뒤의 두 문장을 지운다. */}
          <p className="t-small t-2">
            지금 내 Mac 화면에 보이는 코드만 입력하세요. 코드는 8자리이고 10분 동안 쓸 수 있습니다. Mac에서 코드를 띄우는 기능은 아직 지원하지 않습니다. 지금은 건너뛰고 연결 상태를 볼 수 있습니다.
          </p>
          <div className="field">
            <label className="label" htmlFor="pair-code">Mac 등록 코드</label>
            <input className="input input-code" id="pair-code" autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus
              aria-invalid={problem !== ''} aria-describedby="mac-error" value={code} onChange={(event) => setCode(event.target.value)} />
          </div>
          {message && <ErrorLine id="mac-error">{message}</ErrorLine>}
          <div className="actions">
            <Submit busy={action.busy}>코드 확인</Submit>
            <button className="btn" type="button" onClick={() => void go(home)}>{first ? '나중에 등록' : '취소'}</button>
          </div>
        </form>
      )}

      {stage === 'name' && (
        <form className="auth-form" onSubmit={onSubmit(approve)}>
          <h1 className="t-title-s">기기 이름 정하기</h1>
          <p className="t-small t-2">작업을 보낼 때 실행 위치로 이 이름이 보입니다.</p>
          {/* 서버가 아는 것은 Mac이 스스로 적은 버전뿐이라 사람이 코드를 대조해야 한다. */}
          <p className="t-small t-2">등록하기 전에 코드 <code className="c">{code.toUpperCase()}</code>가 내 Mac 화면에 보이는 코드와 같은지 확인하세요.</p>
          <div className="field">
            <label className="label" htmlFor="mac-name">기기 이름</label>
            <input className="input" id="mac-name" autoComplete="off" autoFocus
              aria-invalid={problem !== ''} aria-describedby="mac-error" value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          {message && <ErrorLine id="mac-error">{message}</ErrorLine>}
          <div className="actions">
            <Submit busy={action.busy}>등록하고 연결 확인</Submit>
            <button className="btn" type="button" onClick={() => enter('code')}>이전</button>
          </div>
        </form>
      )}

      {stage === 'wait' && (
        <div className="auth-form">
          <h1 className="t-title-s" ref={focusOnMount} tabIndex={-1}>Mac에서 로그인하기</h1>
          <p className="t-small t-2">아직 등록이 끝나지 않았습니다. Mac에서 같은 iaser 계정의 비밀번호와 인증 앱 코드를 한 번 입력해 로그인을 마치면 등록이 끝나고 이 화면이 바뀝니다.</p>
          {/* 이 기기의 시계가 틀릴 수 있어 시간이 지난 뒤에도 목록은 계속 확인한다. */}
          {offline ? <ErrorLine>{messageOf('OFFLINE')}</ErrorLine>
            : Date.now() > Date.parse(found.expires_at) ? <ErrorLine>코드의 유효 시간이 지났습니다. Mac에서 새 코드를 받아 다시 입력하세요.</ErrorLine>
            : <p className="ok" role="status"><Mark as="run" /><span>Mac에서 로그인을 마치기를 기다리고 있습니다.</span></p>}
          <div className="actions">
            <button className="btn" type="button" onClick={() => { setCode(''); enter('code'); }}>새 코드 입력</button>
            <button className="btn btn-quiet" type="button" onClick={() => void go(home)}>연결 상태 보기</button>
          </div>
        </div>
      )}
    </Frame>
  );
}
