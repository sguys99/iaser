// .seg 안 칸이 묶음 밖으로 넘치는지 잰다. 사용: NODE_PATH=<playwright-core> node design/tools/seg-overflow.cjs (저장소 루트에서)
const { chromium } = require('playwright-core');
const files = ['S01/A','S01/B','S01/C','S03/B','S04/B','S05/A','S05/B','S05/C','S06/B','S07/B','S07/C'];
(async () => {
  const b = await chromium.launch({ channel: 'chrome' });
  for (const f of files) for (const w of [1440, 1024, 390]) {
    const p = await b.newPage({ viewport: { width: w, height: 900 } });
    await p.goto('file://' + require('path').resolve('design/options', f + '.html')); await p.waitForTimeout(200);
    const r = await p.evaluate(() => {
      let n = 0, over = [];
      for (const s of document.querySelectorAll('.seg')) {
        const sr = s.getBoundingClientRect(); if (!sr.height) continue; n++;
        for (const c of s.children) { const cr = c.getBoundingClientRect(); if (cr.height && (cr.top < sr.top - 0.5 || cr.bottom > sr.bottom + 0.5 || cr.right > sr.right + 0.5)) over.push(Math.round(sr.height) + '/' + Math.round(cr.height)); }
      }
      return n + ' over=' + over.length + (over.length ? ' ' + [...new Set(over)].join(',') : '');
    });
    if (!r.endsWith('over=0') ) console.log(f, w, r);
    await p.close();
  }
  await b.close(); console.log('done');
})();
