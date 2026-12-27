// Owner decisions (approve, reject, edit, connect Google) need the owner's login: no service token can make them,
// by any route, while everything tokens legitimately do keeps working. Rules: requiresOwner() in src/auth.ts.
// Usage (externals running, Postgres at PG_ADMIN_URL): npx tsx scripts/test-owner-only.ts
import { randomBytes } from 'node:crypto';
import { requiresOwner } from '../src/auth.js';
import { EXTERNALS, all, freshDb, killAllWorkers, one, startWorker, waitFor } from './lib.js';

const PORT = 7865;
const failures: string[] = [];
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` — ${JSON.stringify(detail)}`}`);
  if (!cond) failures.push(name);
}

const TOKEN = 'api-secret';
const AGENT = 'agent-token-0123456789abcdefghijklmnopqrstuvwxyz';
const OWNER = 'owner-session';
const LABEL = 'owner:owner@example.com';
const supabase = { SUPABASE_URL: `${EXTERNALS}/supabase`, SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test', OWNER_EMAIL: 'owner@example.com' };
const base = {
  API_TOKEN: TOKEN, CREDENTIALS_AGENT_TOKEN: AGENT, CONNECTION_KEY: randomBytes(32).toString('base64'),
  GOOGLE_CLIENT_ID: 'test-client', GOOGLE_CLIENT_SECRET: 'test-secret',
  GOOGLE_REDIRECT_URI: `http://127.0.0.1:${PORT}/oauth/google/callback`,
  GOOGLE_AUTH_URL: `${EXTERNALS}/google/auth`, GOOGLE_TOKEN_URL: `${EXTERNALS}/google/token`,
  GOOGLE_USERINFO_URL: `${EXTERNALS}/google/userinfo`, GOOGLE_CALENDAR_BASE: `${EXTERNALS}/google/calendar/v3`,
};
const { url, db } = await freshDb('spike_owner_only');
const call = async (token: string | null, method: string, p: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
};
const enc = encodeURIComponent;
let seq = 0;
const seed = async (tool = 'crm.note', payload: object = { note: 'hello' }, agent = 'spike-agent', target = 'ada@example.com') =>
  (await one(db, `insert into ops.actions (agent_id, source_workflow_id, logical_action, target, payload, risk_level, idempotency_key)
    values ($1, 'seed-wf', $2, $3, $4, 'low', $5) returning id::text as id`, [agent, tool, target, payload, `seed:${++seq}`])).id as string;
const action = (id: string) => one(db, `select status, version, payload, decided_by, edited_by from ops.actions where id::text = $1`, [id]);
// Everything an owner decision could change.
const snapshot = async () => JSON.stringify([
  await all(db, `select id, status, version, payload, decided_by, decided_at, edited_by, updated_at from ops.actions order by id`),
  await all(db, `select * from ops.action_edits`), await all(db, `select state from ops.oauth_states`),
  await all(db, `select id, status, account_label from ops.connections order by id`), await all(db, `select * from ops.brief_feedback`),
]);

try {
  await fetch(`${EXTERNALS}/google/admin/reset`, { method: 'POST' });
  // ---- the rule itself ----
  const p = (s: string) => s.split('/').filter(Boolean);
  check('rule: any write under /actions is the owner\'s, including shapes that don\'t exist yet',
    ['POST', 'PATCH', 'PUT', 'DELETE'].every((m) => requiresOwner(m, p('/actions/1')) && requiresOwner(m, p('/actions/1/new-verb/x'))));
  check('rule: reads and running agents are not', !requiresOwner('GET', p('/actions')) && !requiresOwner('GET', p('/attention')) && !requiresOwner('GET', p('/connections'))
    && !requiresOwner('POST', p('/agents/a/run')) && !requiresOwner('POST', p('/webhooks/a')) && !requiresOwner('POST', p('/attention/k/r/dismiss')));

  let w = await startWorker({ id: 'owner-1', port: PORT, dbUrl: url, env: { ...base, ...supabase } });
  const note = await seed();
  const draft = await seed('gmail.draft', { draft: 'original' });
  const hold = await seed('agentops.hold', { briefDate: '2026-12-28' }, 'calendar-prep', 'e1');
  await db.query(`update ops.connections set status = 'reauth_required', last_error = 'invalid_grant: revoked' where id = 'google:primary'`);
  const brief = (await one(db, `insert into ops.briefs (agent_id, brief_date, timezone, time_min, time_max, connection_id, source_workflow_id, headline, items)
    values ('calendar-prep', '2026-12-28', 'America/New_York', now(), now() + interval '1 day', 'google:primary', 'seed-brief', 'h', '[{"eventId":"e1","title":"Acme"}]') returning id`)).id;

  // ---- nobody but the owner ----
  const attention = `/attention/approval_needed/${note}`;
  const ownerOnly: [string, string, unknown?][] = [
    ['POST', `/actions/${note}/approve`, { version: 1, by: LABEL }],
    ['POST', `/actions/${note}/approve/extra`], // the route ignores trailing segments, so the gate must too
    ['POST', `/actions/${note}/reject`],
    ['POST', `/actions/${note}/reject/extra`],
    ['PATCH', `/actions/${draft}`, { version: 1, fields: { draft: 'not the owner' } }],
    ['POST', `${attention}/approve`, { requestId: 'x', version: 1 }],
    ['POST', `${attention}/reject`, { requestId: 'x' }],
    ['POST', `/attention/${enc('approval_needed')}/${enc(note)}/approve?by=owner`, {}],
    ['POST', '/connections/google', { id: 'google:primary' }],
    ['POST', '/connections/google', { id: 'google:second' }],
    ['POST', `/attention/connection_problem/${enc('google:primary')}/reauth`, {}],
    ['POST', `/briefs/${brief}/items/e1/feedback`, { verdict: 'not_useful' }],
    ['POST', `/briefs/${brief}/items/e1/feedback`, { verdict: 'dismissed' }],
  ];
  const before = await snapshot();
  for (const [who, token, want] of [['the API token', TOKEN, 403], ['the credentials agent token', AGENT, 403], ['someone else\'s login', 'other-session', 403], ['no login', null, 401]] as const) {
    const got = [];
    for (const [m, path, b] of ownerOnly) got.push([`${m} ${path}`, (await call(token, m, path, b)).status]);
    check(`${who} is refused (${want}) on every owner-only route`, got.every(([, s]) => s === want), got.filter(([, s]) => s !== want));
  }
  const why = await call(TOKEN, 'POST', `/actions/${note}/approve`);
  check('the refusal says why', /only the owner/.test(why.body.error), why);
  // An encoded verb is not the verb: whatever the status, it must not decide anything.
  await call(TOKEN, 'POST', `${attention}/%61pprove`, {});
  await call(TOKEN, 'POST', `/%61ctions/${note}/approve`, {});
  await call(TOKEN, 'POST', '/connections/%67oogle', {});
  const after = await snapshot();
  check('refused calls changed nothing: no decision, edit, consent link, connection or feedback', after === before, { before, after });

  // ---- what the API token still does ----
  const reads = await Promise.all(['/actions', '/attention', attention, '/connections', '/health', '/runs', '/agents', `/briefs/${brief}`].map(async (r) => [r, (await call(TOKEN, 'GET', r)).status]));
  check('API token still reads proposals, Needs You, connections, health, runs, agents and briefs', reads.every(([, s]) => s === 200), reads);
  const useful = await call(TOKEN, 'POST', `/briefs/${brief}/items/e1/feedback`, { verdict: 'useful' });
  check('API token can still send feedback that withdraws nothing', useful.status === 200 && (await action(hold)).status === 'pending_approval', useful);
  const failed = await seed();
  await db.query(`update ops.actions set status = 'failed', error = 'x' where id::text = $1`, [failed]);
  const ack = await call(TOKEN, 'POST', `/attention/action_failed/${failed}/dismiss`, {});
  check('API token can still clear an informational item', ack.status === 200, ack);

  const finished = async (wf: string) => waitFor(wf, async () => Boolean((await one(db, `select outcome from ops.runs where workflow_id = $1`, [wf]))?.outcome));
  const run = await call(TOKEN, 'POST', '/agents/spike-agent/run', { requestId: 'token-1' });
  await finished(run.body.workflowID);
  const proposed = await all(db, `select status, decided_by from ops.actions where source_workflow_id = $1`, [run.body.workflowID]);
  check('API token still runs an agent; its proposals wait for the owner', run.status === 202 && proposed.length > 0 && proposed.every((a) => a.status === 'pending_approval' && !a.decided_by), { run, proposed });

  // The agents' own approved automation: a policy decision inside the workflow, not an API call.
  await db.query(`update ops.agents set approval_policy = '{"mode":"auto"}' where id = 'spike-agent'`);
  const hook = await call(TOKEN, 'POST', '/webhooks/spike-agent', { eventId: 'auto-1' });
  await finished(hook.body.workflowID);
  const auto = () => all(db, `select status, decided_by from ops.actions where source_workflow_id = $1`, [hook.body.workflowID]);
  await waitFor('automatic actions executed', async () => { const a = await auto(); return a.length > 0 && a.every((x) => x.status === 'executed'); });
  check('policy-approved automation still runs unattended, recorded as policy:auto', hook.status === 202 && (await auto()).every((a) => a.decided_by === 'policy:auto'), await auto());

  // ---- the owner ----
  const ok1 = await call(OWNER, 'POST', `/actions/${note}/approve`);
  await waitFor('approved action executed', async () => (await action(note)).status === 'executed');
  check('owner approves; it executes and is recorded as theirs', ok1.status === 200 && (await action(note)).decided_by === LABEL, ok1);
  const viaAttention = await seed();
  const ok2 = await call(OWNER, 'POST', `/attention/approval_needed/${viaAttention}/approve`, { requestId: 'tap', version: 1 });
  check('owner approves from Needs You', ok2.status === 200 && (await action(viaAttention)).decided_by === LABEL, ok2);
  const [r1, r2] = [await seed(), await seed()];
  const no1 = await call(OWNER, 'POST', `/actions/${r1}/reject`);
  const no2 = await call(OWNER, 'POST', `/attention/approval_needed/${r2}/reject`, {});
  const rejected = [await action(r1), await action(r2)];
  check('owner rejects by both routes', no1.status === 200 && no2.status === 200 && rejected.every((a) => a.status === 'rejected' && a.decided_by === LABEL), rejected);
  const edit = await call(OWNER, 'PATCH', `/actions/${draft}`, { version: 1, fields: { draft: 'my words' } });
  const edited = await action(draft);
  check('owner edits a proposal', edit.status === 200 && edited.payload.draft === 'my words' && edited.version === 2 && edited.edited_by === LABEL, { edit, edited });
  const notUseful = await call(OWNER, 'POST', `/briefs/${brief}/items/e1/feedback`, { verdict: 'not_useful' });
  check('owner\'s "not useful" still withdraws the undecided hold', notUseful.status === 200 && (await action(hold)).status === 'superseded', notUseful);

  const reauth = await call(OWNER, 'POST', `/attention/connection_problem/${enc('google:primary')}/reauth`, {});
  check('owner gets a Google link from Needs You', reauth.status === 200 && /\/google\/auth\?/.test(reauth.body.redirect ?? ''), reauth);
  const start = await call(OWNER, 'POST', '/connections/google', { id: 'google:primary' });
  const consent = (await fetch(start.body.authUrl, { redirect: 'manual' })).headers.get('location')!;
  const cb = await fetch(consent); // Google's redirect carries no login: the single-use state the owner started is the proof
  const conn = await one(db, `select status from ops.connections where id = 'google:primary'`);
  check('owner connects Google end to end', cb.status === 200 && conn.status === 'active', { cb: cb.status, conn });
  const health = await call(TOKEN, 'POST', '/connections/google:primary/check');
  const cal = await call(TOKEN, 'POST', '/connections/google:primary/agent-ops-calendar');
  check('API token can still check the connection the owner made, and its Agent Ops calendar', health.body.ok === true && cal.status === 200 && cal.body.created === false, { health, cal });

  // ---- fails closed ----
  await w.kill();
  w = await startWorker({ id: 'owner-2', port: PORT, dbUrl: url, env: { ...base, SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: '', OWNER_EMAIL: '' } });
  const last = await seed();
  const noLogin = await call(TOKEN, 'POST', `/actions/${last}/approve`);
  check('if owner login isn\'t configured, the API token doesn\'t inherit it', noLogin.status === 403 && (await action(last)).status === 'pending_approval', noLogin);
  await w.kill();
  const open = await startWorker({ id: 'owner-3', port: PORT, dbUrl: url, env: { RAILWAY_ENVIRONMENT: 'production', API_TOKEN: '' }, expectBoot: false });
  const code = await Promise.race([open.exited, new Promise((r) => setTimeout(() => r('still running'), 20_000))]);
  check('the open local mode can\'t start on Railway', code !== 'still running' && code !== 0, code);
} finally {
  await killAllWorkers();
  await db.end();
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nall passed');
process.exit(failures.length ? 1 : 0);
