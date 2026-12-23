import { useState } from 'react';
import { account, leave, nextStep, setup, signIn, startEnroll, trustFactor, verifyCode, faultCode, type Step } from './server.ts';
import { Button, CodeForm, ErrorLine, focusOnMount, Mark, messageOf, onSubmit, stamp, Submit, useAction, When, type Go } from './ui.tsx';
import { Frame, type Place } from './wall.tsx';

const NOTICES = {
  ended: '로그인이 끝났습니다. 오래 쓰지 않았거나, 다른 탭에서 로그아웃했거나, 다른 기기에서 이 기기를 해제한 경우입니다. 다시 로그인하세요.',
  refused: '서버가 이 기기의 로그인을 끝냈습니다. 다른 기기에서 원격 해제했을 수 있습니다. 계속 쓰려면 다시 로그인하세요.',
};

/** 처음 연결할 때만 그린다. 이미 등록한 사람에게 ‘등록 전’이라고 하지 않는다. */
const MAC_LATER: Place = { kind: 'mac', level: 1, name: 'Mac', state: '등록 전', tone: 'dim', deskOnly: true };
/** 서버와 이어진 이 브라우저. */
export const CONNECTED: Place = { kind: 'web', level: 3, show: 'check', to: 'on', name: '이 브라우저', state: '연결됨', mark: 'done' };

export function Login({ notice, go }: { notice?: keyof typeof NOTICES; go: Go }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const { busy, error, setError, run } = useAction(go);
  const wrong = error === 'invalid_credentials';
  const send = () => {
    if (!email.trim() || !password) return setError('EMPTY');
    void run(async () => {
      await signIn(email.trim(), password);
      await go();
    });
  };
  const places: Place[] = [
    { kind: 'web', level: 3, show: 'form', to: 'wait', name: '이 브라우저', state: '로그인할 차례', mark: 'run' },
    { kind: 'server', level: 1, to: 'off', name: 'iaser 서버', state: '로그인하면 이어집니다', tone: 'dim', short: ['iaser 서버', '로그인 전'] },
    ...(setup() === 'done' ? [] : [MAC_LATER]),
  ];
  return (
    <Frame places={places} signedIn={false}>
      <div className="stack c-say">
        <h1 className="t-display">iaser에 로그인</h1>
        {notice && <p className="ok"><Mark as="act" /><span>{NOTICES[notice]}</span></p>}
        <p className="lead">비밀번호를 확인한 뒤 인증 앱 코드를 한 번 더 확인합니다. 저장소와 CLI 로그인 정보는 서버로 보내지 않고 Mac에 둡니다.</p>
      </div>
      <form className="stack c-act" noValidate onSubmit={onSubmit(send)}>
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

type EnrollStep = Extract<Step, { name: 'enroll' }>;

export function Enroll({ spare, factorId, qr, secret, renewed, go }: EnrollStep & { go: Go }) {
  // 자기 화면의 QR 코드는 찍을 수 없으므로 휴대폰과 태블릿은 설정 키로 시작한다. 창 폭이 아니라 기기로 나눈다.
  const [touch] = useState(() => matchMedia('(pointer: coarse)').matches);
  const [byKey, setByKey] = useState(touch);
  const [copy, setCopy] = useState<'none' | 'done' | 'failed'>('none');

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

  // 설정 키를 아직 옮기지 않았으면 코드 칸을 보이지 않는다. 복사하지 못했으면 키를 보며 바로 입력하게 한다.
  const keyShown = byKey && copy !== 'done';
  const app = `${touch ? '이 기기의 ' : ''}${spare ? '예비 ' : ''}인증 앱`;
  const places: Place[] = [
    byKey
      ? { kind: 'mobile', level: 3, show: 'code', to: 'wait', name: app, state: copy === 'none' ? '설정 키를 넣을 곳' : '등록 확인 중', tone: 'live' }
      : { ...CONNECTED, to: 'wait', state: spare ? '연결됨' : '비밀번호 확인' },
    { kind: 'server', level: 3, name: 'iaser 서버', state: `${spare ? '예비 ' : ''}인증 앱 코드 확인 전`, short: ['iaser 서버', '코드 확인 전'] },
  ];
  return (
    <Frame places={places} qr={!byKey && <div className="qr"><img src={qr} alt={`${spare ? '예비' : '첫'} 인증 앱 등록용 QR 코드`} /></div>}>
      <div className="stack c-say">
        <h1 className="t-display">{spare ? '예비 인증 앱 등록' : '인증 앱 등록'}</h1>
        {renewed && copy !== 'done' && (
          <p className="ok" role="status">
            <Mark as="act" /><span>마치지 않은 이전 등록은 더 쓸 수 없어 새로 만들었습니다. 인증 앱에 방금 추가한 iaser 항목이 있으면 지우고 다시 등록하세요.</span>
          </p>
        )}
        {!byKey && <p className="lead">{spare ? '첫 인증 앱과 다른 기기의' : '휴대폰의'} 인증 앱으로 화면의 QR 코드를 찍고, 앱에 나온 6자리 코드를 입력하세요.</p>}
        {keyShown && <p className="lead">설정 키를 복사해 {app}에 붙여 넣으세요. 그다음 이 자리에서 6자리 코드를 입력합니다.</p>}
        {byKey && copy === 'done' && (
          <>
            <p className="lead">인증 앱에 나온 6자리 코드를 입력하세요.</p>
            <p className="ok" role="status"><Mark as="done" /><span>설정 키를 복사했습니다. 인증 앱의 키 직접 입력 메뉴에 붙여 넣으세요.</span></p>
          </>
        )}
        {copy !== 'done' && (
          <p className="fine">{spare && '첫 인증 앱과 다른 기기에 등록해야 한 기기를 잃어버려도 로그인할 수 있습니다. '}인증 앱 예: Google Authenticator, 1Password</p>
        )}
      </div>
      <div className="stack c-act">
        {keyShown && (
          <>
            <div className="key">
              <span className="label">설정 키</span>
              <code>{secret.match(/.{1,4}/g)?.map((part, i) => <span key={i}>{part}</span>)}</code>
            </div>
            <button className="btn btn-primary btn-l btn-wide" type="button" ref={focusOnMount}
              onClick={() => void navigator.clipboard.writeText(secret).then(() => setCopy('done'), () => setCopy('failed'))}>
              설정 키 복사
            </button>
            {copy === 'failed' && <ErrorLine>복사하지 못했습니다. 위 설정 키를 인증 앱에 직접 입력한 뒤 코드를 확인하세요.</ErrorLine>}
          </>
        )}
        {(!keyShown || copy === 'failed') && <CodeForm key={String(byKey)} legend="인증 앱의 6자리 코드" go={go} onCode={onCode} />}
        <div className="links">
          {!byKey ? <button className="link" type="button" onClick={() => setByKey(true)}>설정 키로 등록</button>
            : copy === 'done' ? <button className="link" type="button" onClick={() => setCopy('none')}>설정 키 다시 보기</button>
            : <button className="link" type="button" onClick={() => setByKey(false)}>QR 코드로 등록</button>}
          {/* 예비 등록에서 돌아가면 권유 화면이다. 첫 등록에서 돌아가면 로그인부터 다시 한다. */}
          <Back onBack={spare ? () => go(() => nextStep(true)) : signOut(go)} />
        </div>
      </div>
    </Frame>
  );
}

export function Code({ factorIds, untrusted, go }: Extract<Step, { name: 'code' }> & { go: Go }) {
  const [index, setIndex] = useState(0);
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
  const places: Place[] = [
    { ...CONNECTED, to: 'wait', state: '비밀번호 확인' },
    { kind: 'server', level: 3, to: 'off', name: 'iaser 서버', state: '인증 앱 코드 확인 전', short: ['iaser 서버', '코드 확인 전'] },
    ...(setup() === 'started' ? [MAC_LATER] : []),
  ];
  return (
    <Frame places={places}>
      <div className="stack c-say">
        <h1 className="t-display">인증 앱 코드</h1>
        <p className="lead">비밀번호를 확인했습니다. 인증 앱에서 지금 보이는 6자리 코드를 입력하면 로그인이 끝납니다.</p>
        {untrusted && <ErrorLine>방금 쓴 인증 앱으로는 새 기기를 등록할 수 없습니다. 처음 등록한 인증 앱을 사용하세요. 그 앱도 쓸 수 없다면 README의 ‘로그인을 되찾을 때’를 따르세요.</ErrorLine>}
      </div>
      <div className="stack c-act">
        <CodeForm
          key={index}
          legend={index === 0 ? '인증 앱의 6자리 코드' : `${spareName}의 6자리 코드`}
          hint={several ? (index === 0 ? '첫 인증 앱의 코드를 입력하세요.' : undefined) : `${account()} 계정에 연결한 인증 앱의 코드입니다.`}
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
      </div>
    </Frame>
  );
}

const FIRST_APP: Place = { kind: 'mobile', level: 3, show: 'code', to: 'on', name: '첫 인증 앱', state: '등록됨', mark: 'done', short: ['첫 앱', '등록됨'] };

export function Offer({ first, untrusted, go }: Extract<Step, { name: 'offer' }> & { go: Go }) {
  const trust = useAction(go);
  const skipTo = first ? '건너뛰고 Mac 등록' : '건너뛰고 연결 상태 보기';
  if (untrusted.length > 0) {
    const one = untrusted.length === 1 ? untrusted[0]! : undefined;
    const places: Place[] = [
      FIRST_APP,
      { kind: 'server', level: 3, to: 'off', name: 'iaser 서버', state: '연결됨', mark: 'done', short: ['서버', '연결됨'] },
      {
        kind: 'mobile', level: 2, show: 'diamond', mark: 'act', tone: 'live',
        name: one ? '두 번째 인증 앱' : `다른 인증 앱 ${untrusted.length}개`,
        state: one ? `${stamp(one.at)}에 추가` : '등록을 마치지 않음',
        short: ['확인 필요', one ? stamp(one.at) : `앱 ${untrusted.length}개`],
      },
    ];
    return (
      <Frame places={places}>
        <div className="stack c-say">
          <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>이 인증 앱을 직접 추가했나요?</h1>
          <p className="lead">
            {one ? <><When at={one.at} />에 추가된 예비 인증 앱이</> : `추가된 인증 앱 ${untrusted.length}개가`} 등록을 마치지 않았습니다. 지금은 이 앱으로 새 기기에 로그인할 수 없습니다.
          </p>
        </div>
        <div className="stack c-act">
          <div className="stack stack-s">
            <h2 className="t-title-s">추가한 기억이 없다면</h2>
            <p className="lead">다른 사람이 비밀번호를 알고 있을 수 있습니다. 건너뛴 뒤 비밀번호를 바꾸고 그 인증 앱만 지우세요. 방법은 README의 ‘로그인을 되찾을 때’에 있습니다.</p>
            <div className="c-row"><Button className="btn btn-primary btn-l" onPress={() => go()}>{skipTo}</Button></div>
          </div>
          <div className="stack stack-s">
            <h2 className="t-title-s">직접 추가했다면</h2>
            {/* 하나씩만 승인한다. 한꺼번에 승인하면 내 앱을 마치다가 남이 넣은 앱까지 신뢰하게 된다. */}
            <ul className="stack stack-s">
              {untrusted.map(({ id, at }) => (
                <li key={id} className="c-row">
                  <span id={`app-${id}`} className={one ? 'sr-only' : 'lead'}><When at={at} />에 추가한 인증 앱</span>
                  <Button className="btn btn-l" aria-describedby={`app-${id}`}
                    onPress={() => trust.run(async () => {
                      await trustFactor(id);
                      await go(() => nextStep(true));
                    })}>
                    예비 인증 앱 등록 마치기
                  </Button>
                </li>
              ))}
            </ul>
            {trust.error && <ErrorLine>등록을 마치지 못했습니다. {messageOf(trust.error)}</ErrorLine>}
          </div>
        </div>
      </Frame>
    );
  }
  const places: Place[] = [
    FIRST_APP,
    { kind: 'server', level: 3, to: 'off', name: 'iaser 서버', state: '둘 중 하나로 로그인', short: ['서버', '하나면 로그인'] },
    { kind: 'mobile', level: 1, show: 'plus', name: '예비 인증 앱', state: '비어 있음', tone: 'dim', short: ['예비 앱', '비어 있음'] },
  ];
  return (
    <Frame places={places}>
      <div className="stack c-say">
        <h1 className="t-display" ref={focusOnMount} tabIndex={-1}>예비 인증 앱도 등록할까요?</h1>
        <p className="lead">다른 기기에 하나 더 등록해 두면 첫 기기를 잃어버려도 로그인할 수 있습니다.</p>
      </div>
      <div className="stack stack-s c-act">
        <h2 className="t-title-s">건너뛰면</h2>
        <ul className="why">
          <li>인증 앱이 하나뿐이라, 그 앱을 잃어버리면 새로 로그인할 수 없습니다.</li>
          <li>복구 코드는 없습니다. 비밀번호를 재설정해도 인증 앱 코드가 필요합니다.</li>
          <li>다음에 로그인할 때 이 화면이 다시 나오고, 그때 등록할 수 있습니다.</li>
        </ul>
      </div>
      <div className="c-row c-do">
        <Button className="btn btn-primary btn-l" onPress={() => go(() => startEnroll(true))}>예비 인증 앱 등록</Button>
        <Button className="btn btn-l" onPress={() => go()}>{skipTo}</Button>
      </div>
    </Frame>
  );
}
