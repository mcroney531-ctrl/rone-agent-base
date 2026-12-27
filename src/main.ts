import fs from 'node:fs';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { DBOS, DBOSClient } from '@dbos-inc/dbos-sdk';
import {
  APP_NAME, BUILD_VERSION, DATABASE_URL, DRAIN_TIMEOUT_MS, EXECUTOR_ID, FAKE_PROVIDER_URL, HTTP_PORT, VERSIONING,
  assertListenNotifyWorks, assertNotTransactionPooler,
} from './config.js';
import { pool } from './db.js';
import {
  AGENT_QUEUE, EXECUTOR_QUEUE, agentRun, approveAndEnqueue, editAction, reject, scheduledAgentRun, setExecutorEnqueuer,
} from './workflows.js';
import { deeperPrep } from './calendarPrep.js';
import { briefView, setFeedback } from './briefs.js';
import { listDevices, registerDevice, removeDevice, sendTest, startNotifier, vapidKeys } from './notify.js';
import { OWNER_ONLY_ERROR, agentAllowed, authenticate, callerLabel, isOwner, publicAuthConfig, requiresOwner } from './auth.js';
import { actOnAttention, AgentPausedError, assertNotPaused, attentionDetail, listAgents, listAttention, runAgentNow, setPaused } from './attention.js';
import { markStopped, registerExecutor, startLivenessLoops, sweepDeadExecutors } from './recovery.js';
import { checkGoogleConnection, completeGoogleAuth, ensureAgentOpsCalendar, ensureAgentOpsCalendars, startGoogleAuth } from './connections/google.js';
import { listConnections } from './connections/store.js';
import { assertServedClientCompatible, CLIENT_COMPAT_HEADER, outdatedClient } from './compat.js';
import { handleGmailPush, pushConfig, verifyPushToken } from './ingress.js';
import { addSource, getInterests, listSources, removeSource, setInterests, setSourcePaused } from './feedWatch.js';
import { ConflictError, CredentialError, NotFound, addCheck, asObject, addConsumer, createCredential, credentialEvents, getCredential, listCredentials, removeConsumer, retireCredential, updateCredential } from './credentials.js';
import { FeedError } from './connections/feed.js';

if (process.env.UNSAFE_SKIP_CONNECTION_GUARD === '1') {
  console.warn('[main] UNSAFE_SKIP_CONNECTION_GUARD=1 — connection-mode guard disabled (failure-suite only)');
} else {
  assertNotTransactionPooler(DATABASE_URL);
  await assertListenNotifyWorks(DATABASE_URL);
}

// Multi-statement query = one implicit transaction; the xact lock serializes replicas booting together.
const applySql = (file: string) =>
  pool.query(`select pg_advisory_xact_lock(727274); ${fs.readFileSync(new URL(`../sql/${file}`, import.meta.url), 'utf8')}`);

if (!process.env.API_TOKEN && process.env.RAILWAY_ENVIRONMENT) throw new Error('API_TOKEN must be set when deployed: the API can approve external actions');
const APP_HTML = fs.readFileSync(new URL('../public/app.html', import.meta.url), 'utf8');
// Installable PWA: separate `any` and `maskable` icons (never "any maskable" on one entry: that combination
// can make Android fall back to a Chrome shortcut), scope /app/ with a service worker registered there.
const APP_MANIFEST = JSON.stringify({
  id: '/app/', name: 'Agent Ops', short_name: 'Agent Ops', start_url: '/app/#/', scope: '/app/', display: 'standalone',
  background_color: '#05070d', theme_color: '#05070d',
  icons: [
    { src: '/app/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
    { src: '/app/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    { src: '/app/icons/maskable-192.png', sizes: '192x192', type: 'image/png', purpose: 'maskable' },
    { src: '/app/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
});
const APP_SW = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
const APP_SESSION_JS = fs.readFileSync(new URL('../public/session.js', import.meta.url), 'utf8');
// Identifies the phone-app code this worker serves; an open tab compares it on resume and reloads when it changed.
const APP_BUILD = createHash('sha256').update(APP_HTML).update(APP_SW).update(APP_SESSION_JS).digest('hex').slice(0, 12);
// Boot refuses a MIN_CLIENT_COMPAT that the app it serves doesn't meet (a fresh page would reload forever).
assertServedClientCompatible(APP_HTML);
const APP_ICONS = new Map(fs.readdirSync(new URL('../public/icons/', import.meta.url))
  .filter((f) => f.endsWith('.png')).map((f) => [f, fs.readFileSync(new URL(`../public/icons/${f}`, import.meta.url))]));

await applySql('001_ops_schema.sql');
await applySql('003_connections.sql');
await applySql('004_calendar_prep.sql');
await applySql('005_attention.sql');
await applySql('006_prep_holds.sql');
await applySql('007_brief_view.sql');
await applySql('008_push.sql');
await applySql('009_push_deliveries.sql');
await applySql('010_agent_pause.sql');
await applySql('011_inbox_triage.sql');
await applySql('012_evals.sql');
await applySql('013_follow_up.sql');
await applySql('014_push_ingress.sql');
await applySql('015_feed_watch.sql');
await applySql('016_credentials.sql');
await applySql('017_feed_old_items.sql');
await applySql('018_credential_managed_writes.sql');
await applySql('019_provider_status.sql');
await applySql('020_action_edits.sql');
await applySql('021_model_calls.sql');
await applySql('022_model_call_latency.sql');
await applySql('023_owner_commitments.sql');
// The seed row points the spike agent at a local MCP server; deployed, it lives on another service.
if (process.env.SPIKE_MCP_URL) {
  await pool.query(`update ops.agents set mcp_server_url = $1 where id = 'spike-agent'`, [process.env.SPIKE_MCP_URL]);
}
// Real-model deploys tick less often than the 30s seed (each tick is ~5 paid model calls).
if (process.env.SPIKE_SCHEDULE) {
  await pool.query(`update ops.agents set schedule = $1 where id = 'spike-agent'`, [process.env.SPIKE_SCHEDULE]);
}

DBOS.setConfig({
  name: APP_NAME,
  systemDatabaseUrl: DATABASE_URL,
  systemDatabaseSchemaName: 'dbos',
  systemDatabasePoolSize: Number(process.env.DBOS_POOL_SIZE ?? 10),
  executorID: EXECUTOR_ID,
  ...(VERSIONING === 'patching' ? { enablePatching: true } : BUILD_VERSION ? { applicationVersion: BUILD_VERSION } : {}),
});
await DBOS.launch();
await applySql('002_views.sql');

await DBOS.registerQueue(AGENT_QUEUE, { concurrency: 4 });
await DBOS.registerQueue(EXECUTOR_QUEUE, { concurrency: 8 });

// Approval enqueues through the caller's own transaction client, so this pool is nearly idle.
const client = await DBOSClient.create({
  systemDatabaseUrl: DATABASE_URL, systemDatabaseSchemaName: 'dbos', applicationName: APP_NAME,
  systemDatabasePoolSize: Number(process.env.DBOS_CLIENT_POOL_SIZE ?? 2),
});
setExecutorEnqueuer(async (c, actionId, idempotencyKey) => {
  await client.enqueueInTransaction(c, { queueName: EXECUTOR_QUEUE, workflowName: 'executeAction', workflowID: idempotencyKey }, actionId);
});

// Schedules come from config rows: adding an agent = inserting a row, not deploying code.
const { rows: scheduled } = await pool.query(`select id, schedule, timezone from ops.agents where enabled and schedule is not null`);
if (process.env.DISABLE_SCHEDULES !== '1') {
  await DBOS.applySchedules(
    scheduled.map((a) => ({
      scheduleName: `agent-${a.id}`,
      workflowFn: scheduledAgentRun,
      schedule: a.schedule,
      context: { agentId: a.id },
      cronTimezone: a.timezone, // IANA zone: "8 PM" stays 8 PM local across DST
      queueName: AGENT_QUEUE,
    })),
  );
}

await registerExecutor();
ensureAgentOpsCalendars().catch((e) => console.error(`[connections] boot check failed: ${(e as Error).message}`));
await sweepDeadExecutors();
const stopLiveness = startLivenessLoops();
const stopNotifier = startNotifier();
console.log(`[main] executor=${EXECUTOR_ID} version=${DBOS.applicationVersion} schedules=${scheduled.length}`);

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}
const send = (res: http.ServerResponse, status: number, body: unknown) =>
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body, null, 2));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    // Unauthenticated liveness for the platform healthcheck: says nothing beyond "this process serves".
    if (req.method === 'GET' && url.pathname === '/livez') return send(res, 200, { ok: true, executor: EXECUTOR_ID });
    // Public home + privacy pages: Google requires them to publish the OAuth app to Production.
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/privacy')) {
      const body = url.pathname === '/'
        ? '<h1>Rone Agent Base</h1><p>A private automation service for one person. It reads that person\'s Google Calendar, with their consent, to prepare briefs and propose reminders on a separate "Agent Ops" calendar. There is no public sign-up.</p><p><a href="/privacy">Privacy</a></p>'
        : '<h1>Privacy</h1><p>This service is used only by its owner. With the owner\'s consent it reads their Google Calendar events (read-only) and creates or edits events only on calendars it created itself.</p><p>Calendar data is used solely to produce the owner\'s own briefs and reminders. It is not sold, shared, or used for advertising or model training. OAuth credentials are stored encrypted. Access can be revoked at any time from the Google account\'s security settings (Third-party connections).</p><p>Use of Google user data complies with the Google API Services User Data Policy, including the Limited Use requirements.</p>';
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Rone Agent Base</title><div style="font:16px/1.5 system-ui;max-width:640px;margin:32px auto;padding:0 16px">${body}</div>`);
    }
    // OAuth redirect target: necessarily public (the browser lands here from Google). It trusts only a
    // single-use, unexpired `state` minted when the owner starts Google consent (owner-only).
    if (req.method === 'GET' && url.pathname === '/oauth/google/callback') {
      const page = (status: number, msg: string) =>
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' })
          .end(`<!doctype html><meta name="viewport" content="width=device-width"><p style="font:16px system-ui;padding:24px">${msg}</p>`);
      const code = url.searchParams.get('code');
      const state = url.searchParams.get('state');
      if (url.searchParams.get('error') || !code || !state) return page(400, 'Google sign-in was cancelled or incomplete. Start again from the app.');
      try {
        const { connectionId, account } = await completeGoogleAuth(code, state);
        await ensureAgentOpsCalendars([connectionId]);
        return page(200, `Connected Google as ${escapeHtml(account)}. You can close this tab.`);
      } catch (e) {
        console.error('[oauth] google callback failed:', (e as Error).message);
        return page(400, 'That sign-in link is invalid or expired. Start again from the app.');
      }
    }
    // The phone app shell is public (it holds no data); every call it makes is authenticated below.
    // /app → /app/ so the page sits inside the service worker's scope. The browser keeps the #fragment
    // across the redirect, so magic-link tokens survive it.
    if (req.method === 'GET' && url.pathname === '/app') return res.writeHead(302, { location: `/app/${url.search}` }).end();
    if (req.method === 'GET' && url.pathname === '/app/') {
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'referrer-policy': 'no-referrer' }).end(APP_HTML);
    }
    if (req.method === 'GET' && url.pathname === '/app/config') {
      const pushKey = process.env.CONNECTION_KEY ? (await vapidKeys().catch(() => undefined))?.publicKey ?? null : null;
      return send(res, 200, { ...publicAuthConfig(), pushPublicKey: pushKey, build: APP_BUILD });
    }
    if (req.method === 'GET' && url.pathname === '/app/session.js') {
      return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }).end(APP_SESSION_JS);
    }
    if (req.method === 'GET' && url.pathname === '/app/sw.js') {
      return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' }).end(APP_SW);
    }
    if (req.method === 'GET' && parts[0] === 'app' && parts[1] === 'icons' && APP_ICONS.has(parts[2] ?? '')) {
      return res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }).end(APP_ICONS.get(parts[2]!));
    }
    if (req.method === 'GET' && url.pathname === '/app/manifest.webmanifest') {
      return res.writeHead(200, { 'content-type': 'application/manifest+json' }).end(APP_MANIFEST);
    }

    // Gmail push (src/ingress.ts): authenticated by Pub/Sub's Google-signed OIDC token, not by an app session.
    // A wake-up signal only; 2xx acknowledges, anything else makes Pub/Sub redeliver.
    if (req.method === 'POST' && url.pathname === '/ingress/gmail') {
      const cfg = pushConfig();
      if (!cfg) return send(res, 404, { error: 'push ingress not configured' });
      const v = await verifyPushToken(req.headers.authorization, cfg);
      if (!v.ok) {
        console.warn(`[ingress] rejected gmail push: ${v.reason}`);
        return send(res, 401, { error: 'unauthorized' });
      }
      const out = await handleGmailPush(await readJson(req).catch(() => ({}))); // unparseable → acked as ignored
      return res.writeHead(out.status).end();
    }

    // Compatibility contract (src/compat.ts): a phone-app call from a client too old for this API is refused
    // before it does anything, and the app reloads.
    const outdated = outdatedClient(req.headers[CLIENT_COMPAT_HEADER]);
    if (outdated) return send(res, 426, outdated);

    const auth = await authenticate(req);
    if (!auth.ok) return send(res, auth.status, { error: auth.error });
    if (auth.caller.kind === 'agent' && !agentAllowed(req.method, parts)) {
      return send(res, 403, { error: 'not permitted for this identity' });
    }
    if (requiresOwner(req.method, parts) && !isOwner(auth.caller)) return send(res, 403, { error: OWNER_ONLY_ERROR });
    const by = callerLabel(auth.caller);

    // Which identity this request arrived as. Never echoes the token.
    if (req.method === 'GET' && parts[0] === 'credentials' && parts[1] === 'whoami' && parts.length === 2) {
      return send(res, 200, { identity: auth.caller.kind === 'agent' ? auth.caller.id : auth.caller.kind });
    }

    // Needs You: GET /attention, GET /attention/:kind/:ref, POST /attention/:kind/:ref/:action
    if (parts[0] === 'attention') {
      if (req.method === 'GET' && parts.length === 1) return send(res, 200, await listAttention());
      const [kind, ref] = [decodeURIComponent(parts[1] ?? ''), decodeURIComponent(parts[2] ?? '')];
      if (req.method === 'GET' && parts.length === 3) {
        const d = await attentionDetail(kind, ref);
        return d ? send(res, 200, d) : send(res, 404, { error: 'no longer needs you' });
      }
      if (req.method === 'POST' && parts.length === 4) {
        const body = await readJson(req);
        const r = await actOnAttention(kind, ref, parts[3], by, String(body.requestId ?? ''), typeof body.choice === 'string' ? body.choice : undefined,
          Number.isInteger(body.version) ? Number(body.version) : undefined);
        return send(res, r.status, r);
      }
    }
    if (req.method === 'GET' && url.pathname === '/agents') return send(res, 200, await listAgents());
    // Pause/resume: POST /agents/:id/pause | /resume (idempotent).
    // Research Watch sources (src/feedWatch.ts): the second connection type. Configuration, not workflows.
    if (parts[0] === 'sources') {
      if (req.method === 'GET' && parts.length === 1) return send(res, 200, { sources: await listSources(), interests: await getInterests() });
      if (req.method === 'PUT' && parts[1] === 'interests' && parts.length === 2) {
        const text = String((await readJson(req)).interests ?? '');
        await setInterests(text);
        return send(res, 200, { interests: await getInterests() });
      }
      if (req.method === 'POST' && parts.length === 1) {
        const body = await readJson(req);
        const backfill = Math.max(0, Math.min(20, Number(body.backfill ?? 0) || 0));
        try {
          return send(res, 201, await addSource(String(body.url ?? ''), { backfill, fresh: body.fresh === true }));
        } catch (e) {
          if (e instanceof FeedError) return send(res, 400, { error: `Couldn't add that source: ${e.message}` });
          throw e;
        }
      }
      const id = decodeURIComponent(parts[1] ?? '');
      if (req.method === 'POST' && parts.length === 3 && (parts[2] === 'pause' || parts[2] === 'resume')) {
        return (await setSourcePaused(id, parts[2] === 'pause')) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such source' });
      }
      if (req.method === 'DELETE' && parts.length === 2) return (await removeSource(id)) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such source' });
      return send(res, 404, { error: 'not found' });
    }
    // Credential Watch (src/credentials.ts): tracked credentials, their known consumers and checks. Configuration,
    // not workflows. Values are never accepted; integration rows (Google) are listed read-only.
    if (parts[0] === 'credentials') {
      const id = decodeURIComponent(parts[1] ?? '');
      const actor = { label: by, agent: auth.caller.kind === 'agent' };
      const key = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      const ctxFor = (body: Record<string, unknown>) => ({ actor, key, ifVersion: body.ifVersion, evidence: body.evidence });
      const reply = (r: { status: number; body: unknown }) => send(res, r.status, r.body);
      try {
        if (req.method === 'GET' && parts.length === 1) return send(res, 200, await listCredentials());
        if (req.method === 'POST' && parts.length === 1) {
          const body = asObject<Record<string, unknown>>(await readJson(req));
          return reply(await createCredential(body, ctxFor(body)));
        }
        if (req.method === 'GET' && parts.length === 2) {
          const c = await getCredential(id);
          return c ? send(res, 200, c) : send(res, 404, { error: 'no such credential' });
        }
        if (req.method === 'GET' && parts.length === 3 && parts[2] === 'events') {
          return (await getCredential(id)) ? send(res, 200, await credentialEvents(id)) : send(res, 404, { error: 'no such credential' });
        }
        if (req.method === 'PATCH' && parts.length === 2) {
          const body = asObject<Record<string, unknown>>(await readJson(req));
          return reply(await updateCredential(id, body, ctxFor(body)));
        }
        if (req.method === 'DELETE' && parts.length === 2) {
          return (await retireCredential(id, actor)) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such credential (or not manually tracked)' });
        }
        if (req.method === 'POST' && parts.length === 3 && parts[2] === 'consumers') {
          const body = asObject<Record<string, unknown>>(await readJson(req));
          return reply(await addConsumer(id, body, ctxFor(body)));
        }
        if (req.method === 'DELETE' && parts.length === 4 && parts[2] === 'consumers') {
          return (await removeConsumer(id, parts[3], actor)) ? send(res, 200, { ok: true }) : send(res, 404, { error: 'no such consumer' });
        }
        if (req.method === 'POST' && parts.length === 3 && parts[2] === 'checks') {
          const body = asObject<Record<string, unknown>>(await readJson(req));
          return reply(await addCheck(id, body, ctxFor(body)));
        }
      } catch (e) {
        if (e instanceof CredentialError) return send(res, 400, { error: e.message });
        if (e instanceof NotFound) return send(res, 404, { error: e.message });
        if (e instanceof ConflictError) return send(res, 409, { error: e.message, ...e.detail });
        if (e instanceof SyntaxError) return send(res, 400, { error: 'Body must be valid JSON.' });
        // The schema refuses a key-shaped secret_ref even if the API check were bypassed.
        if ((e as { code?: string }).code === '23514') return send(res, 400, { error: 'That value is not allowed here (it may look like a secret).' });
        throw e;
      }
      return send(res, 404, { error: 'not found' });
    }
    if (req.method === 'POST' && parts[0] === 'agents' && parts[1] && (parts[2] === 'pause' || parts[2] === 'resume') && parts.length === 3) {
      const paused = parts[2] === 'pause';
      if (!(await setPaused(parts[1], paused, by))) return send(res, 404, { error: 'no such agent' });
      return send(res, 200, { ok: true, paused, message: paused ? 'Paused. Scheduled runs will be skipped.' : 'Resumed.' });
    }
    // Push devices: one per browser/device subscription.
    if (parts[0] === 'push' && parts[1] === 'devices') {
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, await listDevices());
      if (req.method === 'POST' && parts.length === 2) {
        const body = await readJson(req);
        try {
          return send(res, 200, await registerDevice(body.subscription as never, String(body.label ?? 'Device'), String(req.headers['user-agent'] ?? '')));
        } catch (e) {
          return send(res, 400, { error: (e as Error).message });
        }
      }
      if (req.method === 'DELETE' && parts.length === 3) return send(res, (await removeDevice(parts[2])) ? 200 : 404, {});
      if (req.method === 'POST' && parts.length === 4 && parts[3] === 'test') {
        const ok = await sendTest(parts[2]);
        return send(res, ok ? 200 : 409, { ok, message: ok ? 'Test notification sent.' : 'Could not send to this device.' });
      }
    }

    if (req.method === 'GET' && url.pathname === '/connections') return send(res, 200, await listConnections());
    // Returns the Google consent URL to open in a browser; re-running it is how re-auth works.
    if (req.method === 'POST' && url.pathname === '/connections/google') {
      const id = String((await readJson(req)).id ?? 'google:primary');
      if (!/^google:[a-z0-9_-]{1,40}$/.test(id)) return send(res, 400, { error: 'id must look like google:<name>' });
      return send(res, 200, { connectionId: id, authUrl: await startGoogleAuth(id) });
    }
    if (req.method === 'POST' && parts[0] === 'connections' && parts[1] && parts[2] === 'check') {
      return send(res, 200, await checkGoogleConnection(decodeURIComponent(parts[1])));
    }
    if (req.method === 'POST' && parts[0] === 'connections' && parts[1] && parts[2] === 'agent-ops-calendar') {
      return send(res, 200, await ensureAgentOpsCalendar(decodeURIComponent(parts[1])));
    }

    if (req.method === 'GET' && url.pathname === '/admin/executors') {
      const { rows } = await pool.query(`select * from ops.executors order by started_at`);
      return send(res, 200, rows);
    }
    // Public DBOS API (not dbos.* tables): which steps a workflow has checkpointed so far.
    if (req.method === 'GET' && parts[0] === 'admin' && parts[1] === 'steps' && parts[2]) {
      const steps = (await DBOS.listWorkflowSteps(decodeURIComponent(parts[2]))) ?? [];
      return send(res, 200, steps.map((s) => ({ id: s.functionID, name: s.name, error: s.error ? String(s.error) : null })));
    }
    // Chaos hook for the real-environment validation: hard-kill this process mid-whatever.
    if (req.method === 'POST' && url.pathname === '/admin/crash' && process.env.ENABLE_CHAOS === '1') {
      send(res, 202, { killing: EXECUTOR_ID });
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50);
      return;
    }
    // Spike-only passthrough so a remote driver can read/steer the fake provider over the private network.
    if (parts[0] === 'admin' && parts[1] === 'provider' && ['stats', 'faults', 'reset'].includes(parts[2] ?? '')) {
      const body = req.method === 'POST' ? JSON.stringify(await readJson(req)) : undefined;
      const r = await fetch(`${FAKE_PROVIDER_URL}/${parts[2]}`, { method: req.method, body });
      return send(res, r.status, await r.json());
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      const [health, attention] = await Promise.all([
        pool.query(`select * from ops.agent_health order by agent_id`),
        pool.query(`select * from ops.attention_queue order by since`),
      ]);
      return send(res, 200, { executor: EXECUTOR_ID, version: DBOS.applicationVersion, agents: health.rows, attention: attention.rows });
    }
    if (req.method === 'GET' && url.pathname === '/actions') {
      const status = url.searchParams.get('status');
      const { rows } = await pool.query(
        `select id, agent_id, logical_action, target, payload, risk_level, status, idempotency_key, result, error, created_at
           from ops.actions where ($1::text is null or status = $1) order by created_at`,
        [status],
      );
      return send(res, 200, rows);
    }
    if (req.method === 'GET' && url.pathname === '/runs') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 1000);
      const { rows } = await pool.query(`select * from ops.v_runs order by created_at desc limit $1`, [limit]);
      return send(res, 200, rows);
    }
    // POST /actions/:id/approve | /actions/:id/reject. Approve may carry { version }: the payload version the
    // caller saw; a newer payload is never approved blind (409 stale).
    if (req.method === 'POST' && parts[0] === 'actions' && parts[1] && ['approve', 'reject'].includes(parts[2] ?? '')) {
      const body = await readJson(req).catch(() => ({} as Record<string, unknown>));
      const out = parts[2] === 'approve' ? await approveAndEnqueue(parts[1], by, Number.isInteger(body.version) ? Number(body.version) : undefined) : await reject(parts[1], by);
      return send(res, out.ok ? 200 : 409, out);
    }
    // PATCH /actions/:id { fields: { draft: "…" }, version }: edit a pending proposal before approving it.
    if (req.method === 'PATCH' && parts[0] === 'actions' && parts[1] && parts.length === 2) {
      const body = await readJson(req);
      if (!Number.isInteger(body.version) || typeof body.fields !== 'object' || body.fields === null) return send(res, 400, { error: 'fields and version required' });
      const out = await editAction(parts[1], body.fields as Record<string, unknown>, Number(body.version), by);
      return out.ok ? send(res, 200, out) : send(res, out.status, { error: out.message, reason: out.reason, version: out.version });
    }
    // Briefs. GET /briefs/:date (YYYY-MM-DD) or /briefs/:uuid; ?agent= defaults to calendar-prep.
    if (req.method === 'GET' && url.pathname === '/briefs') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 14) || 14, 100);
      const { rows } = await pool.query(
        `select id, agent_id, brief_date::text, headline, jsonb_array_length(items) as item_count, mirror_status, seen_at, updated_at
           from ops.briefs order by brief_date desc, agent_id limit $1`, [limit]);
      return send(res, 200, rows);
    }
    if (req.method === 'GET' && parts[0] === 'briefs' && parts[1] && !parts[2]) {
      const key = decodeURIComponent(parts[1]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key) && !/^[0-9a-f-]{36}$/.test(key)) return send(res, 400, { error: 'expected YYYY-MM-DD or brief id' });
      const view = await briefView(key, url.searchParams.get('agent') ?? 'calendar-prep');
      return view ? send(res, 200, view) : send(res, 404, { error: 'no brief' });
    }
    if (req.method === 'POST' && parts[0] === 'briefs' && parts[1] && parts[2] === 'seen' && !parts[3]) {
      const { rowCount } = await pool.query(`update ops.briefs set seen_at = coalesce(seen_at, now()) where id = $1::uuid`, [parts[1]]);
      // Opening the brief also acknowledges any finished deeper prep shown on it.
      await pool.query(`update ops.brief_deeper set seen_at = now() where brief_id = $1::uuid and content is not null and seen_at is null`, [parts[1]]);
      return send(res, rowCount ? 200 : 404, { ok: Boolean(rowCount) });
    }
    // POST /briefs/:id/items/:eventId/deeper | /feedback {verdict}
    if (req.method === 'POST' && parts[0] === 'briefs' && parts[1] && parts[2] === 'items' && parts[3] && ['deeper', 'feedback'].includes(parts[4] ?? '')) {
      const briefId = parts[1];
      const eventId = decodeURIComponent(parts[3]);
      if (!/^[0-9a-f-]{36}$/.test(briefId)) return send(res, 400, { error: 'bad brief id' });
      const { rows } = await pool.query(
        `select (select value->>'title' from jsonb_array_elements(items) where value->>'eventId' = $2) as title from ops.briefs where id = $1::uuid`,
        [briefId, eventId],
      );
      if (!rows[0]?.title) return send(res, 404, { error: 'no such brief item' });
      if (parts[4] === 'deeper') {
        // One deeper pass per item: asking twice returns the same workflow; after a failure, a tap retries.
        const { rows: [last] } = await pool.query(
          `select workflow_id, run_state from ops.v_runs where workflow_id like $1 order by created_at desc limit 1`, [`deeper-${briefId}-${eventId}%`]);
        const workflowID = last?.run_state === 'failed' ? `deeper-${briefId}-${eventId}-retry-${Date.now()}` : `deeper-${briefId}-${eventId}`;
        await DBOS.startWorkflow(deeperPrep, { workflowID, queueName: AGENT_QUEUE })(briefId, eventId);
        return send(res, 202, { workflowID });
      }
      const verdict = String((await readJson(req)).verdict ?? '');
      if (!['useful', 'not_useful', 'dismissed', 'clear'].includes(verdict)) return send(res, 400, { error: 'verdict must be useful | not_useful | dismissed | clear' });
      // These two withdraw the meeting's undecided hold, which is a rejection in effect.
      if (['not_useful', 'dismissed'].includes(verdict) && !isOwner(auth.caller)) return send(res, 403, { error: OWNER_ONLY_ERROR });
      await setFeedback(briefId, eventId, verdict as 'clear', rows[0].title);
      return send(res, 200, { ok: true, verdict });
    }
    // Manual and webhook triggers: thin handlers that start a workflow with a deterministic ID,
    // so a retried request (same requestId/eventId) maps onto the same run instead of a new one.
    if (req.method === 'POST' && parts[0] === 'agents' && parts[1] && parts[2] === 'run') {
      const body = await readJson(req);
      const requestId = String(body.requestId ?? '');
      if (!requestId) return send(res, 400, { error: 'requestId required' });
      const forDate = body.date === undefined ? undefined : String(body.date);
      if (forDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(forDate)) return send(res, 400, { error: 'date must be YYYY-MM-DD' });
      if (!forDate) return send(res, 202, { workflowID: (await runAgentNow(parts[1], requestId)).workflowId });
      await assertNotPaused(parts[1]);
      const workflowID = `manual-${parts[1]}-${requestId}`;
      await DBOS.startWorkflow(agentRun, { workflowID, queueName: AGENT_QUEUE })(parts[1], { type: 'manual', sourceEvent: requestId, forDate });
      return send(res, 202, { workflowID });
    }
    if (req.method === 'POST' && parts[0] === 'webhooks' && parts[1]) {
      const eventId = String((await readJson(req)).eventId ?? '');
      if (!eventId) return send(res, 400, { error: 'eventId required' });
      await assertNotPaused(parts[1]);
      const workflowID = `webhook-${parts[1]}-${eventId}`;
      await DBOS.startWorkflow(agentRun, { workflowID, queueName: AGENT_QUEUE })(parts[1], { type: 'webhook', sourceEvent: eventId });
      return send(res, 202, { workflowID });
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    if (err instanceof AgentPausedError) return send(res, 409, { error: err.message });
    console.error('[http]', err);
    send(res, 500, { error: (err as Error).message });
  }
});
server.listen(HTTP_PORT, () => console.log(`[main] http on :${HTTP_PORT}`));

// Railway sends SIGTERM to the old container during a deploy (pattern B: drain).
// Keep heartbeating while draining so no peer reaps us; anything that outlives the drain window is
// still PENDING under our executor ID and gets resumed by a peer once our heartbeat goes stale.
let shuttingDown = false;
process.on('SIGTERM', async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[main] SIGTERM: draining up to ${DRAIN_TIMEOUT_MS}ms`);
  server.close();
  await DBOS.shutdown({ workflowCompletionTimeoutMS: DRAIN_TIMEOUT_MS });
  stopLiveness();
  stopNotifier();
  await markStopped().catch(() => undefined);
  await client.destroy().catch(() => undefined);
  await pool.end().catch(() => undefined);
  console.log('[main] drained, exiting');
  process.exit(0);
});
