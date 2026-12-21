// 중복 id, aria 참조 대상, data-act 없는 ◆(상태 칩·목록 행·그 밖), 낱말 없는 탭 표식, 승인 블록 행 순서, 단추 순서를 확인한다. 사용: node design/tools/s04-check.mjs design/options/S04/{A,B,C}.html
import { readFileSync } from 'node:fs';
for (const f of process.argv.slice(2)) {
  const h = readFileSync(f, 'utf8');
  const ids = [...h.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dup = ids.filter((v, i) => ids.indexOf(v) !== i);
  const refs = [...h.matchAll(/aria-(?:controls|labelledby|describedby)="([^"]+)"/g)].flatMap((m) => m[1].split(' '));
  const hrefs = [...h.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  const miss = [...new Set([...refs, ...hrefs].filter((r) => !ids.includes(r)))];
  // ◆: 표식 자신에 data-act가 없으면 바로 위 부모(상태 칩이나 목록 행)에 있어야 한다
  const statusNoAct = [...h.matchAll(/<span class="status"([^>]*)><span class="mk mk-act"/g)].filter((m) => !/\sdata-act\b/.test(m[1])).length;
  const rowNoAct = [...h.matchAll(/<a class="row"([^>]*)><span class="mk mk-act"/g)].filter((m) => !/\sdata-act\b/.test(m[1])).length;
  const bare = (h.match(/<span class="mk mk-act" aria-hidden/g) || []).length;
  const covered = [...h.matchAll(/<(?:span class="status"|a class="row")([^>]*)><span class="mk mk-act" aria-hidden/g)].filter((m) => /\sdata-act\b/.test(m[1])).length;
  const actElsewhere = bare - covered;
  const actTotal = (h.match(/class="mk mk-act"/g) || []).length;
  // 표식이 있는 탭에는 낱말(보이는 글이나 sr-only)이 붙어야 한다
  const tabNoWord = [...h.matchAll(/<button class="tab"[^>]*>([\s\S]*?)<\/button>/g)].filter((m) => /class="mk /.test(m[1]) && !/class="sr-only"/.test(m[1])).length;
  const rows = [...h.matchAll(/<section class="approval[^"]*"[\s\S]*?<\/section>/g)].map((m) => [...m[0].matchAll(/<dt>([^<]+)<\/dt>/g)].map((d) => d[1]).join('>'));
  const badRows = rows.filter((r) => r !== '작업>대상>실행 계정>내용>비용>만료>요청 시각');
  const btn = [...h.matchAll(/<div class="actions">([\s\S]*?)<\/div>/g)].map((m) => [...m[1].matchAll(/<\/span>([^<]+)<\/button>|<button[^>]*>([^<]+)<\/button>/g)].map((b) => (b[1] || b[2]).trim())).filter((b) => b.includes('병합 승인'));
  const badBtn = btn.filter((b) => b.join() !== '병합 승인,거절,근거 보기');
  const alerts = [...h.matchAll(/<section class="approval[^"]*" role="(alert|group)"[^>]*aria-labelledby="([^"]+)-h"/g)].map((m) => `${m[2]}:${m[1]}`);
  const go = [...h.matchAll(/<section class="frame"[\s\S]*?(?=<section class="frame"|<\/main>)/g)].map((m) => (m[0].match(/btn-go/g) || []).length);
  console.log(f, { ids: ids.length, dup, miss, actTotal, statusNoAct, rowNoAct, actElsewhere, tabNoWord, approvals: rows.length, alerts: alerts.join(' '), badRows, badBtn, btnGoPerFrame: go.join(',') });
}
