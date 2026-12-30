import { createClient } from '@supabase/supabase-js';
import { startRuns } from '../apps/runner/src/loop.ts';
import { cleanUp } from '../apps/runner/src/scope.ts';

// 강제 종료 시험이 실제 프로세스로 띄우는 실행기. 상주 실행기처럼 지난 것을 치우고 순환을 시작한다.
//
//   node tests/R01.process.ts '{"root", "url", "key", "token", "deviceId", "env"}'

const { root, url, key, token, deviceId, env } = JSON.parse(process.argv[2]!) as {
  root: string; url: string; key: string; token: string; deviceId: string; env: NodeJS.ProcessEnv;
};
const log = (line: string) => console.log(line);
if (!(await cleanUp(root))) log('치우지 못함');
const client = createClient(url, key, { accessToken: () => Promise.resolve(token) });
const runs = await startRuns({ root, client, deviceId, checks: new Map(), log, env });
setInterval(runs.tick, 200);
