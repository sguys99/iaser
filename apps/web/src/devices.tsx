import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { signOut } from './auth.tsx';
import { active, faultCode, isSelf, listDevices, revokeDevice, type Device } from './server.ts';
import { Button, ErrorLine, focusOnMount, Icon, Logo, Mark, messageOf, useAction, When, type Go } from './ui.tsx';

/**
 * 화면이 보이는 동안 기기 목록을 5초마다 다시 받는다. 이 기기가 해제됐으면 로그인으로 돌아간다.
 * shortcut: 5초까지 늦게 안다. W01에서 Realtime을 연결하면 기기 채널(device:<id>)의 알림으로 바꾼다.
 */
export function useDevices(initial: Device[], go: Go) {
  const [state, setState] = useState({ devices: initial, offline: false, checkedAt: new Date() });
  const sent = useRef(0);
  const applied = useRef(0);
  const refresh = async () => {
    const mine = ++sent.current;
    // 이미 반영한 것보다 먼저 보낸 요청의 답만 버린다. 마지막 요청의 답만 받으면 주기보다 느린 서버의 답을 모두 버리게 된다.
    const isOld = () => {
      if (mine < applied.current) return true;
      applied.current = mine;
      return false;
    };
    try {
      const devices = await listDevices();
      if (!isOld()) setState({ devices, offline: false, checkedAt: new Date() });
    } catch (error) {
      if (isOld()) return;
      if (faultCode(error) === 'SESSION') await go();
      else setState((last) => ({ ...last, offline: true }));
    }
  };
  const tick = useEffectEvent(() => {
    if (!document.hidden) void refresh();
  });
  useEffect(() => {
    const onTick = () => tick();
    const timer = setInterval(onTick, 5_000);
    window.addEventListener('online', onTick);
    window.addEventListener('offline', onTick);
    document.addEventListener('visibilitychange', onTick);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', onTick);
      window.removeEventListener('offline', onTick);
      document.removeEventListener('visibilitychange', onTick);
    };
  }, []);
  return { ...state, refresh };
}

export function Devices({ devices: initial, go }: { devices: Device[]; go: Go }) {
  const { devices, offline, checkedAt, refresh } = useDevices(initial, go);
  const [selected, setSelected] = useState('');
  const macs = active(devices, 'mac');
  const browsers = active(devices, 'browser');
  const liveMacs = macs.filter((mac) => mac.live);
  const self = browsers.find(isSelf);
  const removing = devices.find((device) => device.id === selected);

  const close = () => {
    const row = document.getElementById(`revoke-${selected}`);
    setSelected('');
    (row ?? document.getElementById('devices-title'))?.focus();
  };
  const revokeButton = (device: Device) => (
    <button className="btn btn-danger-q" type="button" id={`revoke-${device.id}`} aria-label={`${device.name} 원격 해제`} aria-describedby={`when-${device.id}`}
      aria-pressed={device.id === selected} onClick={() => setSelected(device.id)}>
      원격 해제
    </button>
  );

  return (
    <div className="c-app">
      <nav className="side" aria-label="주 메뉴">
        <div className="side-brand"><Logo /></div>
        {/* 작업창, 계정, 프로젝트는 만든 뒤에 넣는다. */}
        <div className="nav"><a href="/" aria-current="page" onClick={(event) => event.preventDefault()}>연결 상태</a></div>
        {macs.length > 0 && (
          <div className="side-foot">
            <span className="hud">실행 기기</span>
            {macs.map((mac) => <span className="dev" key={mac.id}><Icon name="mac" /><b>{mac.name}</b></span>)}
          </div>
        )}
      </nav>
      <main className="c-main">
        <div className="c-head">
          <h1 className="t-title" id="devices-title" ref={focusOnMount} tabIndex={-1}>연결 상태</h1>
          <p className="t-small t-2">브라우저에서 서버를 거쳐 Mac 실행기까지 이어지는 연결을 위에서 아래로 봅니다.</p>
        </div>

        <section className="inst chain-inst" aria-labelledby="chain-title">
          <header className="ci-head">
            <div className="ci-id">
              <h2 className="ci-title" id="chain-title" aria-live="polite">
                {offline ? <><span className="status" data-act=""><Mark as="act" />연결 끊김</span>iaser 서버</> : `로그인한 기기 ${liveMacs.length + browsers.filter((browser) => browser.live).length}대`}
              </h2>
              <p className="hud"><b>연결 사슬</b> 브라우저에서 Mac까지</p>
            </div>
            <dl className="readouts">
              {offline && <div className="readout"><dt className="hud">마지막 확인</dt><dd><When at={checkedAt} /></dd></div>}
              <div className="readout"><dt className="hud">Mac</dt><dd className="num-xl">{liveMacs.length}<small>대</small></dd></div>
              <div className="readout"><dt className="hud">브라우저</dt><dd className="num-xl">{browsers.filter((browser) => browser.live).length}<small>대</small></dd></div>
            </dl>
          </header>

          <ol className="chain" aria-label="연결 사슬">
            <li>
              <span className="node"><Mark as="done" /></span>
              <span className="who"><b>이 브라우저</b>{self && <span className="t-3">{self.name}, <When at={self.created_at} /> 다중 인증 완료</span>}</span>
              <span className="state">{!offline && <span className="lbl"><Mark as="done" />연결됨</span>}</span>
              <span className="go">
                <Button onPress={signOut(go)}>로그아웃</Button>
              </span>
            </li>
            <li data-wire={offline ? 'off' : undefined} aria-current={offline || undefined}>
              <span className="node" data-act={offline ? '' : undefined}><Mark as={offline ? 'act' : 'done'} /></span>
              <span className="who"><b>iaser 서버</b><span className="t-3">{offline ? '인터넷 연결을 확인하세요. 연결되면 자동으로 다시 확인합니다.' : '지시문, 상태, 결과 요약만 동기화'}</span></span>
              <span className="state">
                {offline ? <span className="status" data-act=""><Mark as="act" />연결 끊김</span> : <span className="lbl"><Mark as="done" />연결됨</span>}
              </span>
              <span className="go">{offline && <Button onPress={refresh}>다시 시도</Button>}</span>
            </li>
            {/* 서버는 아직 실행기가 켜져 있는지 모른다. 켜진 선과 ‘연결됨’을 쓰지 않는다. */}
            {macs.map((mac) => (
              <li key={mac.id} className={macs.length > 1 ? 'sub' : undefined} data-wire="off" data-stub="off" aria-current={mac.id === selected || undefined}>
                <span className="node" data-dim=""><Icon name="mac" /></span>
                <span className="who"><b>{mac.name} 실행기</b><span className="t-3" id={`when-${mac.id}`}>macOS, <When at={mac.created_at} /> 등록</span></span>
                <span className="state t-3">{mac.live ? '실행기 연결 여부는 아직 표시하지 않습니다.' : '로그인 끝남. 다시 쓰려면 새로 등록하세요.'}</span>
                <span className="go">{revokeButton(mac)}</span>
              </li>
            ))}
          </ol>

          {browsers.filter((device) => !isSelf(device)).map((device) => (
            <div className="chain-side" key={device.id}>
              <Icon name={/^(iPhone|iPad|Android)/.test(device.name) ? 'phone' : 'mac'} />
              <b>{device.name}</b><span id={`when-${device.id}`}><When at={device.created_at} /> 등록{!device.live && ', 로그인 끝남'}</span>
              {revokeButton(device)}
            </div>
          ))}
        </section>

        {removing
          ? <Removal key={removing.id} device={removing} refresh={refresh} close={close} go={go} />
          : (
            <div className="actions">
              <button className="btn" type="button" onClick={() => void go(async () => ({ name: 'mac', devices }))}>Mac 등록</button>
            </div>
          )}
      </main>
    </div>
  );
}

function Removal({ device, refresh, close, go }: { device: Device; refresh: () => Promise<void>; close: () => void; go: Go }) {
  const { busy, error, run } = useAction(go);
  const done = device.revoked_at;
  const mac = device.kind === 'mac';
  const heading = useRef<HTMLHeadingElement>(null);
  // 단추가 사라지거나 새로 열리면 초점을 결과로 옮긴다.
  useEffect(() => heading.current?.focus(), [done]);

  const steps = [
    ['해제할 기기 확인', <span id="removing">{device.name}, <When at={device.created_at} /> 등록</span>],
    ['영향 확인', done ? '완료' : '지금 할 일'],
    ['원격 해제', done ? <When at={done} /> : '서버가 이 기기의 로그인을 끝냅니다'],
    ['해제 확인', done ? '서버의 기기 목록에서 확인' : '서버의 기기 목록에서 다시 확인'],
  ] as const;
  const at = done ? 4 : 1;

  return (
    <section className="c-detail" aria-label="원격 해제 단계">
      <div className="c-col">
        <h2 className="t-title-s" ref={heading} tabIndex={-1}>{done ? `${device.name}을(를) 해제했습니다` : `${device.name} 원격 해제`}</h2>
        <ol className="vsteps">
          {steps.map(([label, sub], i) => (
            <li key={label} data-s={i < at ? 'done' : undefined} aria-current={i === at ? 'step' : undefined}>
              <Mark as={i < at ? 'done' : i === at ? 'run' : 'wait'} /><span>{label}</span><span className="sub">{sub}</span>
            </li>
          ))}
        </ol>
      </div>
      <div className="c-col">
        <h3 className="t-title-s">{done ? '해제한 뒤' : '해제하면'}</h3>
        <ul className="impact">
          <li><Icon name="block" /><span>
            {mac
              ? '이 Mac은 서버의 기록을 보거나 바꿀 수 없습니다. 다시 쓰려면 코드로 새로 등록해야 합니다.'
              : '이 브라우저는 서버의 기록을 보거나 바꿀 수 없습니다. 다시 쓰려면 비밀번호와 인증 앱 코드로 새로 로그인해야 합니다.'}
          </span></li>
          {!mac && (
            <li><Icon name="lock" /><span>
              이 브라우저에서 추가한 예비 인증 앱으로는 새 기기를 등록할 수 없게 됩니다. 다음에 로그인할 때 다시 등록을 마칠 수 있습니다.
            </span></li>
          )}
          {mac && (
            <li><Icon name="lock" /><span>
              Mac에 있는 저장소와 로그인 정보(<code className="c">CODEX_HOME</code>, <code className="c">CLAUDE_CONFIG_DIR</code>)는 지우지 않습니다. Mac을 잃어버렸다면 각 공급자 계정에서도 로그아웃하세요.
            </span></li>
          )}
          <li><Icon name="link" /><span>등록한 다른 기기는 그대로입니다. 로그인하는 중이던 기기는 처음부터 다시 로그인해야 합니다.</span></li>
        </ul>
        {error && <ErrorLine>해제하지 못했습니다. {messageOf(error)}</ErrorLine>}
        <div className="actions">
          {done
            ? <button className="btn" type="button" onClick={close}>닫기</button>
            : (
              <>
                <button className="btn btn-danger" type="button" aria-describedby="removing" aria-busy={busy}
                  onClick={() => void run(async () => { await revokeDevice(device.id); await refresh(); })}>
                  {busy ? <><Mark as="run" />해제 중</> : '원격 해제'}
                </button>
                <button className="btn" type="button" onClick={close}>취소</button>
              </>
            )}
        </div>
      </div>
    </section>
  );
}
