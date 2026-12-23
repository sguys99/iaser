import { useEffect, useRef, useState } from 'react';
import { Code, CONNECTED, Enroll, Login, Offer, signOut } from './auth.tsx';
import { Devices, selfPlace, serverPlace } from './devices.tsx';
import { MacSetup } from './mac.tsx';
import { badEnv, faultCode, nextStep, type Step } from './server.ts';
import { Button, focusOnMount, messageOf, type Go } from './ui.tsx';
import { Frame, type Place } from './wall.tsx';

type Work = () => Promise<Step>;

/** 서버와 이어졌는지 모를 때의 벽. */
const unknown = (state: string, mark?: Place['mark']): Place[] => [
  { ...CONNECTED, show: undefined, to: 'off', state: '켜져 있음', mark: undefined },
  { kind: 'server', level: 1, name: 'iaser 서버', state, mark, tone: 'dim' },
];

export function App() {
  const [step, setStep] = useState<Step>({ name: 'checking' });
  const [failure, setFailure] = useState<{ code: string; retry: Work }>();
  const going = useRef(false);

  const go: Go = async (work = nextStep) => {
    // 한 번에 하나만 정한다. 겹치면 늦게 온 옛 답이 새 화면을 덮는다.
    if (going.current) return;
    going.current = true;
    try {
      // 서버가 로그인을 받지 않으면 처음부터 다시 판단한다. nextStep은 SESSION을 스스로 처리한다.
      const next = await work().catch((error: unknown) => {
        if (faultCode(error) === 'SESSION') return nextStep();
        throw error;
      });
      // 앞 화면에서 내린 만큼 새 화면의 제목이 가려지지 않게 한다. 초점을 받는 칸은 그 뒤에 보이는 곳으로 온다.
      scrollTo(0, 0);
      setFailure(undefined);
      setStep(next);
    } catch (error) {
      setFailure({ code: faultCode(error), retry: work });
    } finally {
      going.current = false;
    }
  };

  useEffect(() => {
    if (badEnv.length === 0) void go();
    // 처음 한 번만 판단한다. 이후에는 각 화면이 부른다.
  }, []);

  if (badEnv.length > 0) {
    return (
      <Frame places={unknown('연결 설정 없음')}>
        <div className="stack c-say">
          <h1 className="t-display">서버 설정이 필요합니다</h1>
          <p className="lead">웹을 빌드할 때 아래 환경 변수가 없었거나 형식이 달랐습니다. 값을 넣고 다시 빌드하세요. 넣는 방법은 <code className="c">apps/web/.env.example</code>에 있습니다.</p>
        </div>
        <ul className="why c-act">{badEnv.map((name) => <li key={name}><code className="c">{name}</code></li>)}</ul>
      </Frame>
    );
  }
  if (failure) {
    const offline = failure.code === 'OFFLINE';
    return (
      <Frame places={offline ? [selfPlace(true), serverPlace(true, undefined)] : unknown('지금 확인할 수 없음')}>
        <div className="stack c-say">
          <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>{offline ? '서버에 연결하지 못했습니다' : '상태를 확인하지 못했습니다'}</h1>
          <p className="lead">{offline ? '인터넷 연결을 확인하고 다시 시도하세요. 이 브라우저의 로그인은 지우지 않았습니다.' : messageOf(failure.code)}</p>
        </div>
        <div className="c-row c-do">
          <Button className="btn btn-primary btn-l" onPress={() => go(failure.retry)}>다시 시도</Button>
          {/* 같은 오류가 되풀이되면 다시 시도로는 벗어날 수 없다. 끊긴 동안에는 로그인을 남겨 둔다. */}
          {!offline && <Button className="btn btn-l" onPress={signOut(go)}>로그아웃</Button>}
        </div>
      </Frame>
    );
  }

  switch (step.name) {
    case 'checking':
      return <Frame places={unknown('확인 중', 'run')}><p className="lead" role="status">로그인 상태를 확인하고 있습니다.</p></Frame>;
    case 'login':
      return <Login notice={step.notice} go={go} />;
    case 'enroll':
      return <Enroll key={step.factorId} {...step} go={go} />;
    case 'code':
      return <Code {...step} go={go} />;
    case 'offer':
      return <Offer {...step} go={go} />;
    case 'mac':
      return <MacSetup devices={step.devices} go={go} />;
    case 'devices':
      return <Devices devices={step.devices} go={go} />;
  }
}
