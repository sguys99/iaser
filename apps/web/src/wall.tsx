import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { draw, spots, type Machine } from './pixels.ts';
import { account } from './server.ts';
import { Logo, Mark } from './ui.tsx';

/** 벽에 그리는 기기와 그 아래 이름표. */
export interface Place extends Machine {
  name: string;
  state: string;
  mark?: 'run' | 'act' | 'done';
  tone?: 'dim' | 'live' | 'cut';
  /** 휴대폰에서 줄여 쓰는 [이름, 상태] */
  short?: [string, string];
  /** 휴대폰에서는 지금 관련된 기기만 그린다. */
  deskOnly?: boolean;
}

/** 직전 장면에서 이어져 있던 선. 방금 이어진 선만 한 번 켜지게 한다. */
let joined: string[] = [];

function Wall({ places = [], code, qr }: { places?: Place[]; code?: string; qr?: ReactNode }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const phonePlaces = places.filter((place) => !place.deskOnly).slice(0, 3);
  const scene = JSON.stringify({ places, phonePlaces, code });
  const hasQr = !!qr;

  useEffect(() => {
    const element = canvas.current!;
    const { places, phonePlaces, code } = JSON.parse(scene) as { places: Place[]; phonePlaces: Place[]; code?: string };
    const ofWidth = () => (element.clientWidth < 768 ? phonePlaces : places);
    const links = ofWidth().map(({ name, to }, i, all) => (all[i + 1] && (to === 'on' || hasQr) ? `${name}>${hasQr ? 'QR' : all[i + 1]!.name}` : ''));
    const fresh = matchMedia('(prefers-reduced-motion: reduce)').matches ? [] : links.flatMap((key, i) => (key && !joined.includes(key) ? [i] : []));
    joined = links;
    const paint = (k: number) => draw(element, { machines: ofWidth(), code }, fresh, k);
    let frame = 0;
    const from = performance.now();
    const step = () => {
      const part = Math.min(1, (performance.now() - from) / 240);
      paint(1 - (1 - part) ** 3);
      if (part < 1) frame = requestAnimationFrame(step);
    };
    if (fresh.length > 0) step();
    // 관찰을 시작할 때도 한 번 불려 첫 그림을 그린다.
    const resize = new ResizeObserver(() => {
      if (fresh.length === 0 || performance.now() - from > 240) paint(1);
    });
    resize.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
    };
  }, [scene, hasQr]);

  const left = 8 - (code?.length ?? 0);
  const name = code === undefined
    ? places.map((place) => `${place.name}: ${place.state}`).join(', ')
    : `${code ? `입력한 코드 ${code.replace(/^(.{4})(.)/, '$1-$2')}` : '입력할 코드 자리'}${left > 0 ? `. ${left}자리 남음` : ''}`;
  const desk = spots(places.length, false, hasQr);
  const phone = spots(phonePlaces.length, true);
  return (
    <>
      <canvas ref={canvas} role="img" aria-label={name} />
      {qr && <div className="c-qr">{qr}</div>}
      {/* 같은 내용이 그림의 이름에 있어 낭독기에는 한 번만 읽힌다. */}
      <div aria-hidden="true">
        {places.map((place, i) => {
          const [name, state] = place.short ?? [place.name, place.state];
          const at = phonePlaces.indexOf(place);
          return (
            <div key={i} className={`c-tag${at < 0 ? ' desk-only' : ''}`} data-tone={place.tone}
              style={{ '--x': `${desk[i]}%`, '--w': places.length > 3 ? '20vw' : '28vw', '--x-phone': `${phone[at] ?? 0}%`, '--w-phone': phonePlaces.length > 2 ? '28vw' : '46vw' } as CSSProperties}>
              <b className="desk-only">{place.name}</b>
              <b className="phone-only">{name}</b>
              <span className="desk-only">{place.mark && <Mark as={place.mark} />}{place.state}</span>
              <span className="phone-only">{place.mark && <Mark as={place.mark} />}{state}</span>
            </div>
          );
        })}
      </div>
    </>
  );
}

/** 모든 화면의 틀: 위는 화소 벽, 아래는 조작대. */
export function Frame({ places, code, qr, list, signedIn = true, children }: {
  places?: Place[];
  /** 벽에 크게 켤 등록 코드. 주면 기기 대신 그린다. */
  code?: string;
  qr?: ReactNode;
  /** 조작대를 한 단으로 쓴다. */
  list?: boolean;
  signedIn?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="c-app">
      <header className="c-wall inst">
        <Wall places={places} code={code} qr={qr} />
        <div className="c-bar"><Logo />{signedIn && account() && <code>{account()}</code>}</div>
      </header>
      <main className={list ? 'c-desk c-list' : 'c-desk'}>{children}</main>
    </div>
  );
}
