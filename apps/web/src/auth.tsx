import { useState, type ReactNode } from 'react';
import { leave, nextStep, setup, signIn, startEnroll, trustFactor, verifyCode, faultCode, type Step } from './server.ts';
import { Button, CodeForm, ErrorLine, focusOnMount, Logo, Mark, messageOf, onSubmit, Submit, useAction, When, type Go } from './ui.tsx';

const STAGES = ['로그인', '다중 인증', 'Mac 등록', '계정 연결'];

/** 로그인과 등록 화면의 틀. stage를 주면 처음 연결 단계 막대를 보인다. */
export function Frame({ stage, wide, children }: { stage?: number | false; wide?: boolean; children: ReactNode }) {
  return (
    <div className="c-auth">
      <header className="c-auth-top">
        <div className="c-auth-brand">
          <Logo />
          {stage && <span className="hud">처음 연결 <b>{stage}</b> / 4</span>}
        </div>
        {stage && (
          <ol className="prog" aria-label="처음 연결 단계">
            {STAGES.map((name, i) => {
              // 계정 연결은 C01에서 만든다. 할 수 있는 일처럼 보이지 않게 늘 ‘지원 전’으로 적는다.
              const [mark, sub] = i === 3 ? (['wait', '지원 전'] as const)
                : i + 1 < stage ? (['done', '완료'] as const)
                : i + 1 === stage ? (['run', '지금 할 일'] as const)
                : (['wait', '다음'] as const);
              return (
                <li key={name} data-s={mark === 'done' ? 'done' : undefined} aria-current={i + 1 === stage ? 'step' : undefined}>
                  <Mark as={mark} /><span>{name}</span><span className="sub">{sub}</span>
                </li>
              );
            })}
          </ol>
        )}
      </header>
      <main className={wide ? 'c-reg' : 'auth-col'}>{children}</main>
    </div>
  );
}

const NOTICES = {
  ended: '로그인이 끝났습니다. 오래 쓰지 않았거나, 다른 탭에서 로그아웃했거나, 다른 기기에서 이 기기를 해제한 경우입니다. 다시 로그인하세요.',
  refused: '서버가 이 기기의 로그인을 끝냈습니다. 다른 기기에서 원격 해제했을 수 있습니다. 계속 쓰려면 다시 로그인하세요.',
};

export function Login({ notice, go }: { notice?: keyof typeof NOTICES; go: Go }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, setError, run } = useAction(go);
  const first = setup() !== 'done';
  const wrong = error === 'invalid_credentials';
  const send = () => {
    if (!email.trim() || !password) return setError('EMPTY');
    void run(async () => {
      await signIn(email.trim(), password);
      await go();
    });
  };
  return (
    <Frame stage={first && 1}>
      <h1 className="t-title">iaser에 로그인</h1>
      <p className="t-small t-2">{first && '4단계 중 1단계입니다. '}로그인한 뒤 인증 앱 코드를 확인합니다.</p>
      {notice && <p className="ok"><Mark as="act" /><span>{NOTICES[notice]}</span></p>}
      <form className="auth-form" noValidate onSubmit={onSubmit(send)}>
        <div className="field">
          <label className="label" htmlFor="email">이메일</label>
          <input className="input" id="email" type="email" autoComplete="username" autoFocus required
            aria-invalid={wrong || (error === 'EMPTY' && !email.trim())} aria-describedby="login-error"
            value={email} onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="field">
          <label className="label" htmlFor="password">비밀번호</label>
          <input className="input" id="password" type="password" autoComplete="current-password" required
            aria-invalid={wrong || (error === 'EMPTY' && !password)} aria-describedby="login-error"
            value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
        {error && <ErrorLine id="login-error">{error === 'EMPTY' ? '이메일과 비밀번호를 모두 입력하세요.' : messageOf(error)}</ErrorLine>}
        <Submit busy={busy}>로그인</Submit>
      </form>
    </Frame>
  );
}

const Back = ({ onBack }: { onBack: () => Promise<void> }) => <Button className="link" onPress={onBack}>이전 단계</Button>;
/** 서버의 세션만 끝내고 기기 등록은 남긴다. revoke_device로 해제하면 이 브라우저에서 추가한 예비 인증 앱도 신뢰를 잃는다. */
export const signOut = (go: Go) => () => go(async () => { await leave(); return nextStep(); });

const EnrollHead = ({ email, spare }: { email: string; spare: boolean }) => (
  <div className="head">
    <h1 className="t-title">{spare ? '예비 인증 앱 등록' : '인증 앱 등록'}</h1>
    <p className="t-small t-2">
      {spare
        ? '첫 인증 앱과 다른 기기에 등록하세요. 한 기기를 잃어버려도 로그인할 수 있습니다.'
        : <>4단계 중 2단계입니다. <code className="c">{email}</code>으로 로그인했습니다.</>}
    </p>
  </div>
);

type EnrollStep = Extract<Step, { name: 'enroll' }>;

export function Enroll({ email, spare, factorId, qr, secret, renewed, go }: EnrollStep & { go: Go }) {
  // 자기 화면의 QR 코드는 찍을 수 없으므로 휴대폰과 태블릿은 설정 키로 시작한다. 창 폭이 아니라 기기로 나눈다.
  const [byKey, setByKey] = useState(() => matchMedia('(pointer: coarse)').matches);
  const [copy, setCopy] = useState<'none' | 'done' | 'failed'>('none');
  // 처음 연결에서만 막대를 보인다. 첫 인증 앱을 등록하는 사람은 처음 연결 중이다.
  const stage = (!spare || setup() !== 'done') && 2;

  const onCode = async (code: string) => {
    try {
      await verifyCode(factorId, code);
    } catch (error) {
      const failed = faultCode(error);
      // 서버는 확인하지 않은 등록을 일정 시간 뒤 지운다. 화면의 QR 코드도 더는 쓸 수 없어 새로 받는다.
      if (failed === 'mfa_factor_not_found') return void (await go(async () => ({ ...(await startEnroll(spare)) as EnrollStep, renewed: true })));
      if (failed === 'mfa_verification_failed') return `${messageOf(failed)} 계속 맞지 않으면 인증 앱이 있는 기기의 시간을 자동 설정으로 바꾸세요.`;
      throw error;
    }
    await go(async () => {
      // 신뢰까지 마쳐야 예비 앱으로 쓸 수 있다. 실패하면 nextStep이 신뢰하지 않는 앱을 찾아 마치기 단추를 보인다.
      if (spare) await trustFactor(factorId).catch(() => {});
      return nextStep(true);
    });
  };
  const form = <CodeForm legend="인증 앱의 6자리 코드" go={go} onCode={onCode} />;
  // 예비 등록에서 돌아가면 권유 화면이다. 첫 등록에서 돌아가면 로그인부터 다시 한다.
  const back = <Back onBack={spare ? () => go(() => nextStep(true)) : signOut(go)} />;
  const again = renewed && (
    <p className="ok" role="status">
      <Mark as="act" /><span>마치지 않은 이전 등록은 더 쓸 수 없어 새로 만들었습니다. 인증 앱에 방금 추가한 iaser 항목이 있으면 지우고 다시 등록하세요.</span>
    </p>
  );

  if (!byKey) {
    return (
      <Frame stage={stage}>
        <EnrollHead email={email} spare={spare} />
        {again}
        <div className="qr-pair">
          <div className="qr"><img src={qr} alt={`${spare ? '예비' : '첫'} 인증 앱 등록용 QR 코드`} /></div>
          <div className="beside">
            <p>인증 앱으로 QR 코드를 찍은 뒤 아래에 코드를 입력하세요.</p>
            <button className="link" type="button" onClick={() => setByKey(true)}>설정 키로 등록</button>
            <p className="t-3">인증 앱 예: Google Authenticator, 1Password</p>
          </div>
        </div>
        {form}
        <div className="links">{back}</div>
      </Frame>
    );
  }
  if (copy === 'done') {
    return (
      <Frame stage={stage}>
        <EnrollHead email={email} spare={spare} />
        <p className="ok" role="status"><Mark as="done" /><span>설정 키를 복사했습니다. 인증 앱의 키 직접 입력 메뉴에 붙여 넣으세요.</span></p>
        {form}
        <div className="links"><button className="link" type="button" onClick={() => setCopy('none')}>설정 키 다시 보기</button>{back}</div>
      </Frame>
    );
  }
  return (
    <Frame stage={stage}>
      <EnrollHead email={email} spare={spare} />
      {again}
      <p className="t-small t-2">설정 키를 복사해 이 기기의 인증 앱에 붙여 넣으세요. 인증 앱은 6자리 코드를 만드는 앱입니다. 예: Google Authenticator, 1Password</p>
      <div className="key">
        <span className="label">설정 키</span>
        <code className="c">{secret.match(/.{1,4}/g)?.map((part, i) => <span key={i}>{part}</span>)}</code>
      </div>
      <button className="btn btn-primary" type="button" ref={focusOnMount}
        onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopy('done'), () => setCopy('failed'))}>
        설정 키 복사
      </button>
      {copy === 'failed' && (
        <><ErrorLine>복사하지 못했습니다. 위 설정 키를 인증 앱에 직접 입력한 뒤 코드를 확인하세요.</ErrorLine>{form}</>
      )}
      <div className="links"><button className="link" type="button" onClick={() => setByKey(false)}>QR 코드로 등록</button>{back}</div>
    </Frame>
  );
}

export function Code({ email, factorIds, untrusted, go }: Extract<Step, { name: 'code' }> & { go: Go }) {
  const [index, setIndex] = useState(0);
  const first = setup() === 'started';
  const several = factorIds.length > 1;
  const next = (index + 1) % factorIds.length;
  // 예비 앱이 여럿이면 번호로 구별한다.
  const spareName = factorIds.length > 2 ? `예비 인증 앱 ${index}` : '예비 인증 앱';
  const onCode = async (code: string) => {
    try {
      await verifyCode(factorIds[index]!, code);
    } catch (error) {
      // 그사이 이 인증 앱이 지워졌으면 남은 인증 앱으로 다시 판단한다.
      if (faultCode(error) !== 'mfa_factor_not_found') throw error;
      return void (await go());
    }
    await go(() => nextStep(true));
  };
  return (
    <Frame stage={first && 2}>
      <div className="head">
        <h1 className="t-title">인증 앱 코드</h1>
        <p className="t-small t-2">{first && '4단계 중 2단계입니다. '}<code className="c">{email}</code>으로 로그인했습니다.</p>
      </div>
      {untrusted && <ErrorLine>방금 쓴 인증 앱으로는 새 기기를 등록할 수 없습니다. 처음 등록한 인증 앱을 사용하세요. 그 앱도 쓸 수 없다면 README의 ‘로그인을 되찾을 때’를 따르세요.</ErrorLine>}
      <CodeForm
        key={index}
        legend={index === 0 ? '인증 앱의 6자리 코드' : `${spareName}의 6자리 코드`}
        hint={several ? (index === 0 ? '첫 인증 앱의 코드를 입력하세요.' : undefined) : `${email} 계정에 연결한 인증 앱의 코드입니다.`}
        go={go}
        onCode={onCode}
      />
      <div className="links">
        {several && (
          <button className="link" type="button" onClick={() => setIndex(next)}>
            {next === 0 ? '첫 인증 앱 사용' : '다른 인증 앱 사용'}
          </button>
        )}
        <Back onBack={signOut(go)} />
      </div>
    </Frame>
  );
}

export function Offer({ first, untrusted, go }: Extract<Step, { name: 'offer' }> & { go: Go }) {
  const trust = useAction(go);
  const skip = <Button onPress={() => go()}>{first ? '건너뛰고 Mac 등록' : '건너뛰고 연결 상태 보기'}</Button>;
  if (untrusted.length > 0) {
    return (
      <Frame stage={first && 2}>
        <div className="head">
          <h1 className="t-title" ref={focusOnMount} tabIndex={-1}>예비 인증 앱 등록을 마치지 않았습니다</h1>
          <p className="t-small t-2">아래 인증 앱으로는 아직 새 기기에서 로그인을 마칠 수 없습니다. 직접 추가한 앱일 때만 등록을 마치세요.</p>
        </div>
        {/* 하나씩만 승인한다. 한꺼번에 승인하면 내 앱을 마치다가 남이 넣은 앱까지 신뢰하게 된다. */}
        <ul className="list-plain why">
          {untrusted.map(({ id, at }) => (
            <li key={id} className="app-item">
              <span id={`app-${id}`}><When at={at} />에 추가한 인증 앱</span>
              <Button aria-describedby={`app-${id}`}
                onPress={() => trust.run(async () => {
                  await trustFactor(id);
                  await go(() => nextStep(true));
                })}>
                예비 인증 앱 등록 마치기
              </Button>
            </li>
          ))}
        </ul>
        <p className="t-small t-2">추가한 기억이 없다면 등록을 마치지 말고 건너뛰세요. 다른 사람이 비밀번호를 알고 있을 수 있으니 비밀번호를 바꾸세요. 비밀번호를 바꾸고 그 인증 앱만 지우는 방법은 README의 ‘로그인을 되찾을 때’에 있습니다.</p>
        {trust.error && <ErrorLine>등록을 마치지 못했습니다. {messageOf(trust.error)}</ErrorLine>}
        <div className="part">{skip}</div>
      </Frame>
    );
  }
  return (
    <Frame stage={first && 2}>
      <div className="head">
        <h1 className="t-title" ref={focusOnMount} tabIndex={-1}>예비 인증 앱도 등록할까요?</h1>
        <p className="t-small t-2">{first ? '인증 앱 등록을 마쳤습니다.' : '등록한 인증 앱이 하나뿐입니다.'} 다른 기기에 하나 더 등록해 두면 첫 기기를 잃어버려도 로그인할 수 있습니다.</p>
      </div>
      <div className="part">
        <h2 className="t-title-s">건너뛰면</h2>
        <ul className="list-plain why">
          <li>인증 앱이 하나뿐이라, 그 앱을 잃어버리면 새로 로그인할 수 없습니다.</li>
          <li>복구 코드는 없습니다. 비밀번호를 재설정해도 인증 앱 코드가 필요합니다.</li>
          <li>다음에 로그인할 때 이 화면이 다시 나오고, 그때 예비 인증 앱을 등록할 수 있습니다.</li>
        </ul>
      </div>
      <div className="part">
        <Button className="btn btn-primary" onPress={() => go(() => startEnroll(true))}>예비 인증 앱 등록</Button>
        {skip}
      </div>
    </Frame>
  );
}

export function Accounts({ first, mac, go }: { first: boolean; mac: string; go: Go }) {
  return (
    <Frame stage={first && 4}>
      <div className="head">
        <h1 className="t-title" ref={focusOnMount} tabIndex={-1}>계정 연결</h1>
        <p className="t-small t-2">{mac} 등록을 마쳤습니다. 계정 연결은 아직 지원하지 않습니다. 지금은 등록한 기기를 확인하고 해제할 수 있습니다.</p>
      </div>
      <Button className="btn btn-primary" onPress={() => go()}>연결 상태 보기</Button>
    </Frame>
  );
}
