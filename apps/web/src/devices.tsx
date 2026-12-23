import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { CONNECTED, signOut } from './auth.tsx';
import { active, faultCode, isSelf, listDevices, revokeDevice, type Device } from './server.ts';
import { Button, ErrorLine, focusOnMount, Icon, Mark, messageOf, useAction, When, type Go } from './ui.tsx';
import { Frame, type Place } from './wall.tsx';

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

const MOBILE = /^(iPhone|iPad|Android)/;

/** 서버와 이 브라우저 사이. 끊겼으면 어디가 끊겼는지 켠다. */
export const serverPlace = (offline: boolean, to: Place['to'], place: Partial<Place> = {}): Place => offline
  ? { kind: 'server', level: 1, to: to && 'off', name: 'iaser 서버', state: '연결 끊김', mark: 'act', tone: 'live', short: ['서버', '연결 끊김'] }
  : { kind: 'server', level: 3, to, name: 'iaser 서버', state: '연결됨', mark: 'done', short: ['서버', '연결됨'], ...place };
export const selfPlace = (offline: boolean, state = CONNECTED.state): Place =>
  offline ? { ...CONNECTED, show: undefined, to: 'lost', state: '인터넷 연결 확인', mark: undefined, short: ['이 브라우저', '켜져 있음'] } : { ...CONNECTED, state };

/** 등록은 확인했지만 켜져 있는지는 모르는 기기들. 여럿이면 하나로 묶어 센다. 어느 기기인지는 아래 표에 있다. */
export function group(devices: Device[], offline: boolean): Place[] {
  const [one, second] = devices;
  if (!one) return [];
  const mac = one.kind === 'mac';
  const ended = devices.filter((device) => !device.live).length;
  const name = !second ? one.name : `${mac ? 'Mac' : '다른 브라우저'} ${devices.length}대`;
  const state = offline ? '지금 확인할 수 없음'
    : ended === devices.length ? '로그인 끝남'
    : ended > 0 ? `${ended}대는 로그인 끝남`
    : mac ? '등록됨, 접속 여부 모름' : '로그인됨';
  return [{
    kind: mac ? 'mac' : MOBILE.test(one.name) ? 'mobile' : 'web', small: !mac,
    level: offline || ended === devices.length ? 1 : 2, tone: offline || ended === devices.length ? 'dim' : undefined,
    name, state, short: [name, offline ? '확인 못 함' : state === '등록됨, 접속 여부 모름' ? '접속 여부 모름' : state],
  }];
}

export function Devices({ devices: initial, go }: { devices: Device[]; go: Go }) {
  const { devices, offline, checkedAt, refresh } = useDevices(initial, go);
  // 닫은 뒤에도 id를 남겨 초점을 돌려줄 단추를 안다.
  const [removing, setRemoving] = useState({ id: '', open: false });
  const macs = active(devices, 'mac');
  const browsers = active(devices, 'browser');
  const self = browsers.find(isSelf);
  const others = browsers.filter((device) => !isSelf(device));
  const target = removing.open && devices.find((device) => device.id === removing.id);

  if (target) {
    const close = () => setRemoving({ id: target.id, open: false });
    const rest = (list: Device[]) => list.filter((device) => device.id !== target.id);
    return <Removal key={target.id} device={target} rest={[...group(rest(macs), offline), ...group(rest(others), offline)]} offline={offline} refresh={refresh} close={close} go={go} />;
  }

  const places = [selfPlace(offline), serverPlace(offline, 'off'), ...group(macs, offline), ...group(others, offline)];
  return (
    <Frame places={places} list>
      <div className="c-hd">
        <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>{offline ? '서버와 연결이 끊겼습니다' : '연결 상태'}</h1>
        <p className="lead" role="status">{offline && '인터넷 연결을 확인하세요. 이어지면 자동으로 다시 확인합니다.'}</p>
        {offline
          ? <Button className="btn btn-primary" onPress={refresh}>다시 시도</Button>
          : <button className="btn" type="button" onClick={() => void go(async () => ({ name: 'mac', devices }))}>Mac 등록</button>}
      </div>
      {/* 이어졌는지는 벽이 말한다. 표는 시각과 조작을 맡고, 여럿일 때 어느 기기의 로그인이 끝났는지만 덧붙인다. */}
      <ul className="c-dev" aria-label="등록한 기기">
        {self && (
          <li>
            <b>이 브라우저</b>
            <span>{self.name}</span>
            <span>{offline ? <>마지막 확인 <When at={checkedAt} /></> : <><When at={self.created_at} /> 로그인</>}</span>
            <Button onPress={signOut(go)}>로그아웃</Button>
          </li>
        )}
        {[...macs, ...others].map((device) => {
          const mac = device.kind === 'mac';
          return (
            <li key={device.id}>
              <b>{device.name}</b>
              <span>{mac ? 'macOS' : MOBILE.test(device.name) ? '모바일 브라우저' : '다른 브라우저'}</span>
              <span id={`when-${device.id}`}>
                <When at={device.created_at} /> {mac ? '등록' : '로그인'}{!device.live && (mac ? ', 로그인 끝남. 다시 쓰려면 새로 등록하세요.' : ', 지금은 로그인 끝남')}
              </span>
              <button className="btn btn-out" type="button" aria-label={`${device.name} 원격 해제`} aria-describedby={`when-${device.id}`}
                ref={device.id === removing.id ? focusOnMount : null} onClick={() => setRemoving({ id: device.id, open: true })}>
                원격 해제
              </button>
            </li>
          );
        })}
      </ul>
    </Frame>
  );
}

/** 받침에 맞는 조사. 영문은 아는 이름만 소리에 맞추고, 읽는 법을 모르면 조사를 뺀다. */
function withObject(name: string) {
  if (/(mac|chrome)$/i.test(name)) return `${name}을`;
  if (/(safari|firefox|edge)$/i.test(name)) return `${name}를`;
  if (!/[가-힣]$/.test(name)) return name;
  return `${name}${(name.charCodeAt(name.length - 1) - 0xac00) % 28 ? '을' : '를'}`;
}

function Removal({ device, rest, offline, refresh, close, go }: {
  device: Device;
  rest: Place[];
  offline: boolean;
  refresh: () => Promise<void>;
  close: () => void;
  go: Go;
}) {
  const { busy, error, run } = useAction(go);
  const done = device.revoked_at;
  const mac = device.kind === 'mac';
  // '이 브라우저'는 지금 쓰는 브라우저다. 해제할 대상은 '그 브라우저'로 부른다.
  const what = mac ? '이 Mac' : '그 브라우저';
  const heading = useRef<HTMLHeadingElement>(null);
  // 단추가 사라지거나 새로 열리면 초점을 결과로 옮긴다.
  useEffect(() => heading.current?.focus(), [done]);

  const places: Place[] = [
    { ...selfPlace(offline, '그대로'), deskOnly: true },
    serverPlace(offline, done ? 'off' : 'cut', done ? { short: undefined } : { state: `${what}의 로그인을 끝냄`, mark: undefined, short: ['iaser 서버', '로그인을 끝냄'] }),
    {
      kind: mac ? 'mac' : MOBILE.test(device.name) ? 'mobile' : 'web', level: done ? 1 : 2,
      name: device.name, state: done ? '해제됨' : '해제할 기기', tone: done ? 'dim' : 'cut',
    },
    // 벽에는 네 자리까지 놓는다. 나머지는 닫으면 표에 있다.
    ...rest.slice(0, 1).map((place): Place => ({ ...place, small: true, deskOnly: true })),
  ];
  return (
    <Frame places={places}>
      <div className="stack c-say">
        <h1 className="t-display" id="removing" ref={heading} tabIndex={-1}>{withObject(device.name)} {done ? '해제했습니다' : '해제할까요?'}</h1>
        <p className="lead" id="removing-when">
          {done
            ? <><When at={done} />에 서버가 {what}의 로그인을 끝냈습니다. 서버의 기기 목록에서 확인했습니다.</>
            : <><When at={device.created_at} />에 {mac ? '등록한 Mac입니다' : '로그인한 브라우저입니다'}. 해제하면 서버가 {what}의 로그인을 바로 끝냅니다.</>}
        </p>
      </div>
      <ul className="impact c-act">
        <li><Icon name="block" /><span>
          {mac
            ? '이 Mac은 서버의 기록을 보거나 바꿀 수 없습니다. 다시 쓰려면 코드로 새로 등록해야 합니다.'
            : '그 브라우저는 서버의 기록을 보거나 바꿀 수 없습니다. 다시 쓰려면 비밀번호와 인증 앱 코드로 새로 로그인해야 합니다.'}
        </span></li>
        <li><Icon name="lock" /><span>
          {mac
            ? <>Mac에 있는 저장소와 로그인 정보(<code className="c">CODEX_HOME</code>, <code className="c">CLAUDE_CONFIG_DIR</code>)는 지우지 않습니다. Mac을 잃어버렸다면 각 공급자 계정에서도 로그아웃하세요.</>
            : '그 브라우저에서 추가한 예비 인증 앱으로는 새 기기를 등록할 수 없게 됩니다. 다음에 로그인할 때 다시 등록을 마칠 수 있습니다.'}
        </span></li>
        <li><Icon name="link" /><span>등록한 다른 기기는 그대로입니다. 로그인하는 중이던 기기는 처음부터 다시 로그인해야 합니다.</span></li>
      </ul>
      <div className="c-row c-do">
        {error && <ErrorLine>해제하지 못했습니다. {messageOf(error)}</ErrorLine>}
        {done
          ? <button className="btn btn-l" type="button" onClick={close}>닫기</button>
          : (
            <>
              <button className="btn btn-danger btn-l" type="button" aria-describedby="removing removing-when" aria-busy={busy}
                onClick={() => void run(async () => { await revokeDevice(device.id); await refresh(); })}>
                {busy ? <><Mark as="run" />해제 중</> : '원격 해제'}
              </button>
              <button className="btn btn-l" type="button" onClick={close}>취소</button>
            </>
          )}
      </div>
    </Frame>
  );
}
