import { useEffect, useRef, useState } from 'react';
import { Code, Enroll, Frame, Login, Offer } from './auth.tsx';
import { Devices } from './devices.tsx';
import { MacSetup } from './mac.tsx';
import { badEnv, faultCode, nextStep, type Step } from './server.ts';
import { focusOnMount, Mark, messageOf, type Go } from './ui.tsx';

type Work = () => Promise<Step>;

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
      <Frame>
        <h1 className="t-title">서버 설정이 필요합니다</h1>
        <p className="t-small t-2">웹을 빌드할 때 아래 환경 변수가 없었거나 형식이 달랐습니다. 값을 넣고 다시 빌드하세요.</p>
        <ul className="list-plain">{badEnv.map((name) => <li key={name}><code className="c">{name}</code></li>)}</ul>
        <p className="t-small t-2">넣는 방법은 <code className="c">apps/web/.env.example</code>에 있습니다.</p>
      </Frame>
    );
  }
  if (failure) {
    return (
      <Frame>
        <h1 className="t-title" ref={focusOnMount} tabIndex={-1}>
          {failure.code === 'OFFLINE' ? '서버에 연결하지 못했습니다' : '상태를 확인하지 못했습니다'}
        </h1>
        <p className="t-small t-2">
          {failure.code === 'OFFLINE' ? '인터넷 연결을 확인하고 다시 시도하세요. 이 브라우저의 로그인은 지우지 않았습니다.' : messageOf(failure.code)}
        </p>
        <Retry onRetry={() => go(failure.retry)} />
      </Frame>
    );
  }

  switch (step.name) {
    case 'checking':
      return <Frame><p className="t-small t-2" role="status"><Mark as="run" /> 로그인 상태 확인 중</p></Frame>;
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

function Retry({ onRetry }: { onRetry: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      className="btn btn-primary"
      type="button"
      aria-busy={busy}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        await onRetry();
        setBusy(false);
      }}
    >
      {busy ? <><Mark as="run" />확인 중</> : '다시 시도'}
    </button>
  );
}
