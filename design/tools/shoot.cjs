#!/usr/bin/env node
// 시안 HTML을 폭별로 전체 캡처하고 가로 넘침·잘림을 보고한다. 제품 코드가 아닌 디자인 검수용.
// shortcut: playwright-core를 저장소 의존성으로 두지 않고 NODE_PATH로 찾는다. B01에서 pnpm 의존성으로 옮긴다.
// 사용: NODE_PATH=<playwright-core가 있는 node_modules> node design/tools/shoot.cjs <html> --widths 1440,1024 [--height 900] [--out 폴더] [--dark]
const path = require('path');
const { chromium } = require('playwright-core');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i < 0 ? def : args[i + 1]; };
const file = args.find((a, i) => !a.startsWith('--') && !(args[i - 1] || '').match(/^--(widths|height|out)$/));
if (!file) { console.error('html 파일 경로가 필요합니다'); process.exit(2); }
const widths = opt('--widths', '1440').split(',').map(Number);
const height = Number(opt('--height', '900'));
const out = opt('--out', null);
const scheme = args.includes('--dark') ? 'dark' : 'light';

// 브라우저에서 실행: 화면 밖으로 나가거나 말줄임 없이 잘린 요소를 찾는다. data-scroll 안쪽은 의도한 가로 스크롤로 보고 제외.
function findIssues() {
  const vw = window.innerWidth, issues = [];
  const label = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '';
    return `${el.tagName.toLowerCase()}${cls} "${(el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40)}"`;
  };
  if (document.documentElement.scrollWidth > vw + 1) issues.push(`페이지 가로 넘침 ${document.documentElement.scrollWidth}px > ${vw}px`);
  for (const el of document.body.querySelectorAll('*')) {
    if (el.closest('[data-scroll]')) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if (r.width && r.right > vw + 1) issues.push(`화면 밖 ${Math.round(r.right - vw)}px: ${label(el)}`);
    // .sr-only는 화면 낭독용으로 일부러 1px에 가둔 글이라 잘림으로 세지 않는다.
    const clips = /hidden|clip/.test(cs.overflowX) && cs.textOverflow !== 'ellipsis' && !el.classList.contains('sr-only');
    if (clips && el.scrollWidth > el.clientWidth + 1) issues.push(`잘림 ${el.scrollWidth - el.clientWidth}px: ${label(el)}`);
  }
  return [...new Set(issues)];
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  let failed = 0;
  for (const w of widths) {
    const page = await browser.newPage({ viewport: { width: w, height }, colorScheme: scheme });
    await page.goto('file://' + path.resolve(file));
    await page.evaluate(() => document.fonts.ready);
    const issues = await page.evaluate(findIssues);
    if (out) {
      const name = `${path.basename(file, '.html')}-${w}${scheme === 'dark' ? '-dark' : ''}.png`;
      await page.screenshot({ path: path.join(out, name), fullPage: true });
    }
    console.log(`${file} @${w}px ${scheme}: ${issues.length ? issues.length + '건' : '문제 없음'}`);
    issues.slice(0, 20).forEach((s) => console.log('  - ' + s));
    failed += issues.length;
    await page.close();
  }
  await browser.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e.message); process.exit(2); });
