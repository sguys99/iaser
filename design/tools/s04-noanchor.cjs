// 기준점(anchor)을 지원하지 않는 브라우저 흉내: 기준점 선언을 지우고 @supports not 조건을 참으로 바꾼 사본에서
// B 수동 장면 대화 쪽 알림이 입력 상자·대화·읽던 위치 글과 겹치지 않는지 잰다. 사용: NODE_PATH=<playwright-core> node design/tools/s04-noanchor.cjs [dark|light] (저장소 루트에서)
const fs = require('fs'), path = require('path'), os = require('os');
const { chromium } = require('playwright-core');
const theme = process.argv[2] || 'dark';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's04-noanchor-')), s04 = path.join(dir, 'design/options/S04');
fs.mkdirSync(s04, { recursive: true });
fs.symlinkSync(path.resolve('design/system'), path.join(dir, 'design/system'));
fs.copyFileSync('design/options/S04/B.html', path.join(s04, 'B.html'));
let css = fs.readFileSync('design/options/S04/options.css', 'utf8').split('\n').filter((l) => !/anchor-name: --b-composer|anchor-scope|anchor\(--b-composer/.test(l)).join('\n');
if (!css.includes('@supports not (anchor-name: --a)')) throw new Error('대체 규칙 없음');
fs.writeFileSync(path.join(s04, 'options.css'), css.replace('@supports not (anchor-name: --a)', '@supports (display: block)'));
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  for (const w of [1024, 1100, 1148]) {
    const p = await b.newPage({ viewport: { width: w, height: 900 } });
    await p.goto('file://' + path.join(s04, 'B.html') + '?theme=' + theme);
    await p.evaluate(() => document.fonts.ready);
    await p.click('#s-manual .seg label:has(.seg-conv)');
    console.log(`${theme} ${w} 대화 쪽`, JSON.stringify(await p.$eval('#s-manual .app', (a) => {
      const t = a.querySelector(':scope > .toast-at').getBoundingClientRect();
      const hit = (r) => r.width && !(r.right <= t.left || r.left >= t.right || r.bottom <= t.top || r.top >= t.bottom);
      const text = (el) => { const r = document.createRange(); r.selectNodeContents(el); return r.getBoundingClientRect(); };
      const hits = [...a.querySelectorAll('.b-conv .composer, .b-compose .btn, .b-thread > *, .top .seg, .top .dev')].filter((e) => hit(e.getBoundingClientRect())).map((e) => e.className.split(' ')[0]);
      if (hit(text(a.querySelector('.b-conv .b-pos')))) hits.push('b-pos 글');
      return { top: Math.round(t.top - a.getBoundingClientRect().top), hits };
    })));
    await p.close();
  }
  await b.close();
  fs.rmSync(dir, { recursive: true });
})();
