import { useEffect, useState } from 'react';
import { group, selfPlace, serverPlace, useDevices } from './devices.tsx';
import { active, approvePairing, checkPairing, endSetup, type Device } from './server.ts';
import { Button, ErrorLine, focusOnMount, Mark, messageOf, onSubmit, Submit, useAction, type Go } from './ui.tsx';
import { Frame, type Place } from './wall.tsx';

const USED = '코드가 맞지 않거나 이미 쓰였거나 유효 시간이 지났습니다. Mac에 지금 표시된 코드를 입력하세요.';

const LOST = '앞서 보낸 승인이 처리됐을 수 있습니다. Mac에서 로그인을 마치면 이 화면이 바뀝니다. 바뀌지 않으면 Mac에서 새 코드를 받아 입력하세요.';

export function MacSetup({ devices: initial, go }: { devices: Device[]; go: Go }) {
  // Mac을 한 번도 등록하지 않았으면 처음 연결이다.
  const first = initial.every((device) => device.kind !== 'mac');
  const { devices, offline } = useDevices(initial, go);
  const [stage, setStage] = useState<'code' | 'name' | 'wait'>('code');
  const [code, setCode] = useState('');
  const [name, setName] = useState('작업용 Mac');
  const [found, setFound] = useState<{ version: string; until?: number }>({ version: '' });
  const [problem, setProblem] = useState('');
  const action = useAction(go);
  const left = useLeft(stage === 'wait' ? found.until : undefined);
  const message = problem || (action.error && messageOf(action.error));

  const added = active(devices, 'mac').find((mac) => initial.every(({ id }) => id !== mac.id));
  const home = async () => {
    endSetup();
    return { name: 'devices', devices } as const;
  };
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
      // 방금 확인한 코드의 남은 시간이 0분에서 10분 사이가 아니면 이 기기의 시계가 틀린 것이다. 그때는 남은 시간을 모른다고 본다.
      const until = Date.parse(pairing.expires_at);
      const known = until > Date.now() && until - Date.now() <= 600_000;
      setFound({ version: pairing.runner_version, until: known ? until : undefined });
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

  if (added) return <Added mac={added} offline={offline} go={go} />;

  const typed = code.toUpperCase().replace(/[\s-]/g, '').slice(0, 8);
  const shown = <code className="c">{`${typed.slice(0, 4)}-${typed.slice(4)}`}</code>;

  if (stage === 'code') {
    return (
      <Frame code={typed}>
        <div className="stack c-say">
          <h1 className="t-display">Mac에 표시된 코드 입력</h1>
          <p className="lead">지금 내 Mac 화면에 보이는 8자리 코드를 입력하세요. 코드는 10분 동안 쓸 수 있습니다.</p>
          {/* C01에서 실행기가 코드를 띄우면 이 문장을 지운다. */}
          <p className="fine">Mac에서 코드를 띄우는 기능은 아직 지원하지 않습니다. 지금은 건너뛰고 연결 상태를 볼 수 있습니다.</p>
        </div>
        <form className="stack c-act" onSubmit={onSubmit(check)}>
          <div className="field">
            <label className="label" htmlFor="pair-code">Mac 등록 코드</label>
            <input className="input input-code" id="pair-code" autoComplete="off" autoCapitalize="characters" spellCheck={false} autoFocus
              aria-invalid={problem !== ''} aria-describedby="mac-error" value={code} onChange={(event) => setCode(event.target.value)} />
          </div>
          {message && <ErrorLine id="mac-error">{message}</ErrorLine>}
          <div className="c-row">
            <Submit busy={action.busy}>코드 확인</Submit>
            <button className="btn btn-l" type="button" onClick={() => void go(home)}>{first ? '나중에 등록' : '취소'}</button>
          </div>
        </form>
      </Frame>
    );
  }

  if (stage === 'name') {
    return (
      <Frame code={typed}>
        <div className="stack c-say">
          <h1 className="t-display">기기 이름 정하기</h1>
          {/* 서버가 아는 것은 Mac이 스스로 적은 버전뿐이라 사람이 코드를 대조해야 한다. */}
          <p className="lead">등록하기 전에 코드 {shown}가 내 Mac 화면에 보이는 코드와 같은지 확인하세요.</p>
          <p className="fine">Mac이 알려 온 정보: macOS, 실행기 {found.version}</p>
        </div>
        <form className="stack c-act" onSubmit={onSubmit(approve)}>
          <div className="field">
            <label className="label" htmlFor="mac-name">기기 이름</label>
            <input className="input" id="mac-name" autoComplete="off" autoFocus
              aria-invalid={problem !== ''} aria-describedby="mac-hint mac-error" value={name} onChange={(event) => setName(event.target.value)} />
            <p className="hint" id="mac-hint">작업을 보낼 때 실행 위치로 이 이름이 보입니다.</p>
          </div>
          {message && <ErrorLine id="mac-error">{message}</ErrorLine>}
          <div className="c-row">
            <Submit busy={action.busy}>등록하고 연결 확인</Submit>
            <button className="btn btn-l" type="button" onClick={() => enter('code')}>이전</button>
          </div>
        </form>
      </Frame>
    );
  }

  const label = name.trim();
  const places: Place[] = [
    { ...selfPlace(offline), deskOnly: true },
    serverPlace(offline, 'wait', { state: '코드 승인', short: ['iaser 서버', '코드 승인'] }),
    offline
      ? { kind: 'mac', level: 1, name: label, state: '지금 확인할 수 없음', tone: 'dim', short: [label, '확인 못 함'] }
      : { kind: 'mac', level: 2, show: 'form', name: label, state: 'Mac에서 로그인하세요', mark: 'act', tone: 'live', short: [label, '로그인하세요'] },
  ];
  return (
    <Frame places={places}>
      <div className="stack c-say">
        <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>이제 Mac에서 로그인하세요</h1>
        <p className="lead">Mac에서 같은 iaser 계정의 비밀번호와 인증 앱 코드를 한 번 입력하면 등록이 끝납니다. 그때 이 화면이 저절로 바뀝니다.</p>
      </div>
      <div className="stack c-act">
        <ol className="checks" aria-label="Mac 등록에 남은 일">
          <li data-s="done"><Mark as="done" /><span>코드 {shown} 승인</span></li>
          <li aria-current="step"><Mark as="run" /><span>Mac에서 비밀번호와 인증 앱 코드 입력</span></li>
          <li><Mark as="wait" /><span>{label} 등록</span></li>
        </ol>
        {/* 남은 시간은 이 기기의 시계로 센다. 시계가 틀릴 수 있어 지났다고 단정하지 않고 목록도 계속 확인한다. */}
        {offline ? <ErrorLine>{messageOf('OFFLINE')}</ErrorLine>
          : left === 0 ? <ErrorLine>코드의 유효 시간이 지났을 수 있습니다. Mac에서 로그인이 되지 않으면 새 코드를 받아 다시 입력하세요.</ErrorLine>
          : left !== undefined && (
            <div className="c-left">
              <span className="t-2">이 코드를 쓸 수 있는 시간</span>
              <span className="countdown num-xl">{Math.floor(left / 60)}<small>분</small>{left % 60}<small>초</small></span>
            </div>
          )}
      </div>
      <div className="c-row c-do">
        <button className="btn btn-l" type="button" onClick={() => { setCode(''); enter('code'); }}>새 코드 입력</button>
        <button className="btn btn-quiet btn-l" type="button" onClick={() => void go(home)}>연결 상태 보기</button>
      </div>
    </Frame>
  );
}

/** until까지 남은 초. until을 모르면 undefined다. 첫 그림은 옛 시각으로 셀 수 있어 10분을 넘기지 않는다. */
function useLeft(until?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === undefined) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 1_000);
    return () => clearInterval(timer);
  }, [until]);
  return until === undefined ? undefined : Math.min(600, Math.max(0, Math.ceil((until - now) / 1000)));
}

function Added({ mac, offline, go }: { mac: Device; offline: boolean; go: Go }) {
  const places: Place[] = [
    { ...selfPlace(offline), deskOnly: true },
    serverPlace(offline, 'off', { short: undefined }),
    ...group([mac], offline),
  ];
  return (
    <Frame places={places}>
      <div className="stack c-say">
        <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>Mac 등록을 마쳤습니다</h1>
        <p className="lead">계정 연결은 아직 지원하지 않습니다. 지금은 등록한 기기를 확인하고 해제할 수 있습니다.</p>
      </div>
      <div className="c-row c-do"><Button className="btn btn-primary btn-l" onPress={() => go()}>연결 상태 보기</Button></div>
    </Frame>
  );
}
