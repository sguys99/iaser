// C의 줄 링크 전환과 단계 고르기, B 1024 전환 단추와 승인 알림 줄, B 의견 넘침·자리(1101~1300)·입력 상자·알림 위치, A 알림 위치, ◆ 목록 행 색을 브라우저에서 확인한다
// 사용: NODE_PATH=<playwright-core> node design/tools/s04-behave.cjs [dark|light] (저장소 루트에서)
const { chromium } = require('playwright-core');
const path = require('path');
const base = 'file://' + path.resolve('design/options/S04');
const q = '?theme=' + (process.argv[2] || 'dark');
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const disp = (sel) => p.$eval(sel, (e) => getComputedStyle(e).display);
  const look = (sel) => p.$eval(sel, (e) => { const s = getComputedStyle(e); return `${s.backgroundColor} / ${s.boxShadow}`; });
  const live = () => p.evaluate(() => { const i = document.createElement('i'); i.style.color = 'var(--live)'; document.body.append(i); const c = getComputedStyle(i).color; i.remove(); return c; });
  const raised = () => p.evaluate(() => { const i = document.createElement('i'); i.style.background = 'var(--raised)'; document.body.append(i); const c = getComputedStyle(i).backgroundColor; i.remove(); return c; });

  await p.goto(base + '/C.html' + q);
  console.log('C 기본: 검토', await disp('.c3 .res-rev'), '수정', await disp('.c3 .res-fix'));
  console.log('C ◆ 목록 행 표식 색', await p.$eval('#s-review .c-list .row[data-act] > .mk', (e) => getComputedStyle(e).color), '= --live', await live());
  await p.goto(base + '/C.html' + q + '#c3-t21');
  console.log('C #c3-t21: 검토', await disp('.c3 .res-rev'), '수정', await disp('.c3 .res-fix'));
  console.log('  21행 바탕/선', await look('#c3-t21'), '| --raised', await raised());
  console.log('  의견 발췌 가리킨 줄', await look('#s-review .excerpt .ln[data-ref]'));
  await p.click('.c3 .c-pick:has(.r-hand)');
  console.log('C 인계 고름:', await disp('.c3 .res-hand'), '검토', await disp('.c3 .res-rev'));

  await p.goto(base + '/B.html' + q);
  const rev = () => p.$eval('#b3n-rev', (e) => getComputedStyle(e).display);
  const conv = () => p.$eval('#b3n-wp .b-conv', (e) => getComputedStyle(e).display);
  const apl = () => p.$eval('#b3n-rev .b-apline', (e) => getComputedStyle(e).display);
  const segTxt = await p.$eval('#b3n-wp >> xpath=ancestor::div[contains(@class,"app")]//label[.//input[contains(@class,"seg-conv")]]', (e) => e.textContent);
  console.log('B 1024 처음: 검토', await rev(), '대화', await conv(), '승인 알림 줄', await apl(), '| 대화 단추 글', JSON.stringify(segTxt));
  console.log('B 1440 승인 알림 줄', await p.$eval('#b3-rev .b-apline', (e) => getComputedStyle(e).display), '| 1440 전환 단추', await p.$eval('#b3-wp >> xpath=ancestor::div[contains(@class,"app")]//div[contains(@class,"seg")]', (e) => getComputedStyle(e).display));
  await p.click('#b3n-wp >> xpath=ancestor::div[contains(@class,"app")]//label[.//input[contains(@class,"seg-conv")]]');
  console.log('B 1024 대화로: 검토', await rev(), '대화', await conv(), '대화 쪽 승인 판', await p.$eval('#b3nap-h', (e) => e.getBoundingClientRect().height > 0));
  await p.goto(base + '/B.html' + q + '#b3-l15');
  const r = await p.$eval('#b3-l15', (e) => { const n = e.nextElementSibling.getBoundingClientRect(); const l = e.getBoundingClientRect(); return [Math.round(n.top - l.top), Math.round(l.right), Math.round(n.left)]; });
  console.log('B 의견1 위 차이, 줄 오른쪽 끝, 의견 왼쪽:', r.join(', '));
  console.log('B 15행 바탕/선', await look('#b3-l15'));
  // D03: 계기 라벨·값 글꼴, 전환 단추 높이, 잠긴 판, 1024에서 요약만 장면도 마지막에 보던 쪽(검토)
  console.log('B 계기 라벨/값', await p.$eval('#s-review .b-strip .bs-ro', (e) => { const dt = getComputedStyle(e.querySelector('dt')), dd = getComputedStyle(e.querySelector('dd')); return `${dt.fontFamily.split(',')[0]} ${dt.fontSize} / ${dd.fontFamily.split(',')[0]} ${dd.fontSize}/${dd.lineHeight}`; }));
  console.log('B 잠긴 판', await p.$eval('#b6ap-why', (e) => `${e.className} 점선=${getComputedStyle(e).borderStyle}`), '잠긴 단추', await p.$$eval('#s-summary .approval-locked .actions .btn', (bs) => bs.map((b) => `${b.textContent}:${b.getAttribute('aria-disabled') || '-'}:${b.getAttribute('aria-describedby') || '-'}:${b.querySelector('[data-icon=lock]') ? '자물쇠' : '-'}`).join(' ')));
  // 배치(2026-12-21): 검토 영역 왼쪽, 대화 오른쪽 400. 분할 단추는 ‘검토 | 대화’
  console.log('B 1440 배치', await p.$eval('#b3-wp', (e) => { const r = e.querySelector('.b-rev').getBoundingClientRect(), c = e.querySelector('.b-conv').getBoundingClientRect(); return `검토 ${Math.round(r.left)}~${Math.round(r.right)} / 대화 ${Math.round(c.left)}~${Math.round(c.right)}(${Math.round(c.width)}) / DOM 첫 쪽 ${e.firstElementChild.className}`; }));
  console.log('B 분할 단추 칸 순서', await p.$eval('#s-review .seg', (e) => [...e.children].map((l) => l.textContent.trim()).join(' | ')));
  const b7 = await p.$eval('#s-manual', (f) => {
    const t = f.querySelector('.toast-at').getBoundingClientRect();
    const hit = (r) => !(r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom);
    return [...f.querySelectorAll('.composer, .approval, .b-rev-body .code, .b-rev-body .actions .btn, .b-conv')].filter((el) => hit(el.getBoundingClientRect())).map((el) => el.className);
  });
  console.log('B 1440 수동 알림이 겹치는 것', JSON.stringify(b7));
  await p.setViewportSize({ width: 1024, height: 900 });
  await p.goto(base + '/B.html' + q);
  console.log('B 1024 요약만: 검토', await p.$eval('#b6-rev', (e) => getComputedStyle(e).display), '대화', await p.$eval('#b6-wp .b-conv', (e) => getComputedStyle(e).display), '알림 줄', await p.$eval('#b6-rev .b-apline', (e) => getComputedStyle(e).display), '| 전환 단추 높이', await p.$eval('#s-summary .seg', (e) => e.getBoundingClientRect().height));

  // D03 재검토(N1): 1101~1300을 1px 간격으로 넓히며 의견 상자와 변경량 막대가 검토 영역 밖으로 나가는 수를 센다(0이어야 함)
  await p.setViewportSize({ width: 1440, height: 900 });
  await p.goto(base + '/B.html' + q);
  const outside = () => p.evaluate(() => { let c = 0; for (const el of document.querySelectorAll('.b-rev .b-note, .b-rev .dbar')) { const r = el.getBoundingClientRect(); if (!r.width) continue; const v = el.closest('.b-rev').getBoundingClientRect(); if (r.right > v.right + 0.5 || r.left < v.left - 0.5) c++; } return c; });
  // 같은 구간(1300까지)에서 의견이 대상 줄 바로 뒤 형제이고, 넓으면 위 끝 차이 0, 좁으면 줄 아래인지도 센다
  const misplaced = () => p.evaluate(() => [...document.querySelectorAll('.b-anchor')].filter((a) => a.offsetParent).filter((a) => {
    const ln = a.querySelector(':scope > .ln'), n = a.querySelector(':scope > .b-note'); const L = ln.getBoundingClientRect(), N = n.getBoundingClientRect();
    return !(ln.nextElementSibling === n && (getComputedStyle(n).position === 'absolute' ? Math.round(N.top - L.top) === 0 : N.top >= L.bottom - 0.5));
  }).length);
  const bad = [], badPlace = [];
  for (let w = 1101; w <= 1300; w++) { await p.setViewportSize({ width: w, height: 900 }); const n = await outside(); if (n) bad.push(`${w}:${n}`); const m = await misplaced(); if (m) badPlace.push(`${w}:${m}`); }
  console.log('B 1101~1300 검토 영역 밖 의견·막대', bad.length ? bad.join(' ') : 0, '| 의견 자리 위반', badPlace.length ? badPlace.join(' ') : 0);
  // 폭별(1440·1160·1024): 의견 자리, 입력 상자 바닥 붙음(R1), 수동 알림 겹침(R3, 1024는 대화 쪽으로 바꾼 뒤도)
  for (const w of [1440, 1300, 1160, 1024]) {
    await p.setViewportSize({ width: w, height: 900 });
    await p.goto(base + '/B.html' + q);
    const note = await p.$eval('#b3-rev', (v) => { const f = v.querySelector('.b-file'); const n = v.querySelector('.b-note').getBoundingClientRect(); return `검토 ${Math.round(v.getBoundingClientRect().width)} / 의견 ${getComputedStyle(v.querySelector('.b-note')).position}, 왼쪽 ${Math.round(n.left - f.getBoundingClientRect().left)}`; });
    // 의견 자리: 의견은 대상 줄 바로 뒤 형제다. 넓으면(absolute) 위 끝이 줄 위 끝과 같고, 좁으면(static) 줄 아래 끝보다 아래다
    const place = await p.evaluate(() => [...document.querySelectorAll('.b-anchor')].filter((a) => a.offsetParent).map((a) => {
      const ln = a.querySelector(':scope > .ln'), n = a.querySelector(':scope > .b-note');
      const L = ln.getBoundingClientRect(), N = n.getBoundingClientRect(), pos = getComputedStyle(n).position;
      const ok = ln.nextElementSibling === n && (pos === 'absolute' ? Math.round(N.top - L.top) === 0 : N.top >= L.bottom - 0.5);
      return `${ln.id}:${pos[0]}${pos === 'absolute' ? Math.round(N.top - L.top) : '+' + Math.round(N.top - L.bottom)}${ok ? '' : '✗'}`;
    }));
    console.log(`B ${w} 의견 자리(a=옆 위 끝 차이, s=줄 아래 간격)`, place.join(' '), place.some((x) => x.endsWith('✗')) ? '→ 위반' : '→ 위반 0');
    const gap = await p.evaluate(() => [...document.querySelectorAll('.b-conv')].filter((c) => c.offsetParent).map((c) => Math.round(c.getBoundingClientRect().bottom - c.querySelector('.composer').getBoundingClientRect().bottom)));
    const toast = async () => p.$eval('#s-manual', (f) => {
      const t = f.querySelector('.toast-at').getBoundingClientRect();
      const hit = (r) => r.width && !(r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom);
      return [...f.querySelectorAll('.composer, .b-compose .btn, .approval, .b-rev-body .code, .b-rev-body .actions .btn, .b-strip, .b-hrow, .b-thread .msg-body, .b-thread .msg-foot')].filter((el) => hit(el.getBoundingClientRect())).map((el) => el.className);
    });
    console.log(`B ${w} ${note} | 대화 열 바닥-입력 상자 아래 끝`, JSON.stringify([...new Set(gap)]), '| 수동 알림 겹침', JSON.stringify(await toast()));
    if (w === 1024) {
      await p.click('#s-manual .seg label:has(.seg-conv)');
      const c = await p.$eval('#s-manual', (f) => { const t = f.querySelector('.toast-at').getBoundingClientRect(), m = f.querySelector('.composer').getBoundingClientRect(); return `알림 아래 끝 ${Math.round(t.bottom)}, 입력 상자 위 끝 ${Math.round(m.top)}, 오른쪽 끝 차이 ${Math.round(m.right - t.right)}`; });
      const g = await p.$eval('#s-manual .b-conv', (v) => Math.round(v.getBoundingClientRect().bottom - v.querySelector('.composer').getBoundingClientRect().bottom));
      console.log('B 1024 수동 대화 쪽:', c, '| 대화 열 바닥-입력 상자 아래 끝', g, '| 겹침', JSON.stringify(await toast()));
    }
  }

  for (const w of [1440, 1024]) {
    await p.setViewportSize({ width: w, height: 900 });
    await p.goto(base + '/A.html' + q);
    console.log(`A ${w} ◆ 목록 행 표식 색`, await p.$eval('#s-review .side .row[data-act] > .mk', (e) => getComputedStyle(e).color));
    // 알림이 입력 상자, 요청문, 단추, 메시지와 겹치지 않는지
    const ov = await p.$eval('#s-manual', (f) => {
      const t = f.querySelector('.toast-at').getBoundingClientRect();
      const hit = (r) => !(r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom);
      const names = [];
      for (const el of f.querySelectorAll('.composer, .a-thread .code, .a-thread .actions .btn, .a-thread .msg-body, .a-thread .a-hand, .a-thread .approval, .a-thread .msg-head > *')) if (hit(el.getBoundingClientRect())) names.push(el.className);
      const c = f.querySelector('.composer').getBoundingClientRect();
      return { toast: [Math.round(t.left), Math.round(t.top), Math.round(t.right), Math.round(t.bottom)], composerTop: Math.round(c.top), overlaps: names };
    });
    console.log(`A ${w} 수동 알림`, JSON.stringify(ov));
  }
  await b.close();
})();
