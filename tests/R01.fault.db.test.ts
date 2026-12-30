import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll } from 'vitest';
import { faults } from './faults.ts';
import {
  add, addFolder, api, approve, as, claim, closeClients, createUser, key, ok, ready, registerBrowser, signInMfa, skipped, sql, startPairing, type User,
} from './supabase.ts';

// R01.fault.test.ts와 같은 시나리오를 실제 DB의 판정으로 돌린다. 격리 대역은 R01.loop.db.test.ts와 같다.

let user: User;
let browser: SupabaseClient;
let token: string;
let deviceId: string;

beforeAll(async () => {
  if (!ready) return;
  const created = await createUser();
  user = created.user;
  browser = as(created.session.access_token);
  await registerBrowser(browser, '브라우저');
  const pairing = await startPairing();
  token = (await signInMfa(user)).access_token;
  ok(await approve(browser, pairing.code));
  deviceId = ok(await claim(as(token), pairing)) as string;
}, 120_000);
afterAll(closeClients);

faults(`장애와 경합 (${ready ? '임시 Supabase' : skipped})`, ready, async () => {
  const projectId = await add(browser, 'projects', { name: 'iaser' });
  const trusted = new Set<string>();
  const value = (query: string) => (runId: string) => sql(query.replaceAll('$1', `'${runId}'`));
  const stepId = value('select step_id from public.runs where id = $1');
  return {
    deviceId, key, token,
    upstream: async (op, body, headers) => {
      if (op === 'step') return { status: 200, data: await stepId(String(body.runId)) };
      const response = await fetch(`${api}/rest/v1/rpc/${op}`, {
        method: 'POST', headers: { apikey: key, authorization: headers.authorization!, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, data: await response.json() };
    },
    account: async (provider) => {
      const id = await add(browser, 'accounts', { device_id: deviceId, provider, alias: provider });
      await sql(`update public.accounts set status = 'connected', checked_at = now(), billing = 'included' where id = '${id}'`);
      await add(browser, 'project_accounts', { project_id: projectId, account_id: id, tools: ['read', 'edit'] });
      return id;
    },
    submit: async (input) => {
      if (!trusted.has(input.scopeRef)) await addFolder(browser, projectId, deviceId, input.scopeRef);
      trusted.add(input.scopeRef);
      return (ok(await browser.rpc('submit', {
        v: 1, op: 'submit', id: randomUUID(), projectId, deviceId, windowId: randomUUID(), taskId: randomUUID(), stepId: randomUUID(), inputVersion: 1, mode: 'write',
        location: 'mac', deadline: new Date(Date.now() + 3_600_000).toISOString(), ...input,
      })) as { runId: string }).runId;
    },
    state: value(`select state || coalesce(' ' || code, '') from public.runs where id = $1`),
    cancel: async (runId) => ok(await browser.rpc('cancel', { v: 1, op: 'cancel', id: randomUUID(), runId, inputVersion: 1 })) as unknown,
    expire: (runId) => sql(`select private.settle('${user.id}', lease_until) from public.runs where id = '${runId}' and state = 'claimed'`),
    allowed: async (runId) => Number(await value(`select count(*) from public.run_events where run_id = $1 and state = 'dispatching'`)(runId)),
  };
});
