// S03 바닥 연결 사슬 넘침(가로 넘침, 오른쪽 잘림, 세로 넘침). 사용: NODE_PATH=<playwright-core> node design/tools/s03-bottom.cjs <저장소 루트, 보통 .> <시작> <끝> <간격> [light]
// D03 3차 검토 측정에 세로 넘침과 줄 수를 더한 것
const path = require('path');
const { chromium } = require('playwright-core');
const [root, a, b, step, theme] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  for (const f of ['A', 'B', 'C']) {
    const page = await browser.newPage({ viewport: { width: +a, height: 900 } });
    await page.goto('file://' + path.resolve(root, `design/options/S03/${f}.html`) + (theme === 'light' ? '?theme=light' : ''));
    await page.evaluate(() => document.fonts.ready);
    const bad = [];
    for (let w = +a; w <= +b; w += +step) {
      await page.setViewportSize({ width: w, height: 900 });
      const r = await page.evaluate(() => {
        const out = [];
        document.querySelectorAll('.ws').forEach((ws) => {
          const bot = ws.querySelector(':scope > .ws-bot, .ws-bot'); if (!bot) return;
          const over = bot.scrollWidth - bot.clientWidth;
          // 자식 끝이 사슬 오른쪽 안쪽 여백을 넘는지
          const br = bot.getBoundingClientRect(); const pr = parseFloat(getComputedStyle(bot).paddingRight);
          let maxR = 0; for (const c of bot.children) { const cr = c.getBoundingClientRect(); if (cr.width) maxR = Math.max(maxR, cr.right); }
          const cut = Math.round(maxR - (br.right - pr));
          const vover = bot.scrollHeight - bot.clientHeight;
          const lines = new Set([...bot.children].filter(c => c.getBoundingClientRect().width).map(c => Math.round(c.getBoundingClientRect().top / 4))).size;
          window.__lines = Math.max(window.__lines || 1, lines);
          if (over > 1 || cut > 1 || vover > 1) out.push(ws.closest('section').id + ' ws' + Math.round(ws.clientWidth) + ' over' + over + ' cut' + cut + ' v' + vover);
        });
        return out;
      });
      if (r.length) bad.push(w + ': ' + r.join('; '));
    }
    console.log(f, theme || 'dark', bad.length ? bad.slice(0, 12).join('\n  ') : '넘침 0', '최대 줄 수', await page.evaluate(() => window.__lines || 1));
    await page.close();
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(2); });
