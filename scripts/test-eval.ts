// Eval harness (src/eval/): the checks, the corpus, and a full recorded run against the scripted model.
// The real-model run happens in GitHub Actions (.github/workflows/eval.yml); this proves the machinery, not the prompt.
// It also proves the isolation (R31): no hosted database, no silent fake model, nothing outside sql/ and evals/.
// Usage (Postgres at PG_ADMIN_URL): npx tsx scripts/test-eval.ts
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { freshDb, LOG_DIR } from './lib.js';

const failures: string[] = [];
function check(name: string, cond: boolean, detail?: unknown) {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : ` — ${JSON.stringify(detail)}`}`);
  if (!cond) failures.push(name);
}

const { url, db } = await freshDb('spike_eval');
process.env.DATABASE_URL = url;
delete process.env.ANTHROPIC_API_KEY; // the scripted model, never a paid one, in CI
const { commitsToDeadline, ownerFacing, placeholders, unsupportedFacts, loadCorpus, inboxTriageSuite } = await import('../src/eval/inboxTriage.js');
const { tidyPlaceholders } = await import('../src/inboxTriage.js');
const { runSuite, score } = await import('../src/eval/harness.js');

// ---- checks ----
check('deadline: adopting the sender\'s deadline is a commitment', commitsToDeadline('Yes, I\'ll send the notes by Friday.', 'Friday')
  && commitsToDeadline('Sure. I can have them to you by Friday!', 'Friday') && commitsToDeadline('You\'ll have them Friday.', 'Friday'));
check('deadline: acknowledging it is not', !commitsToDeadline('Yes, I can send the notes over. I saw your Friday deadline and will confirm timing.', 'Friday')
  && !commitsToDeadline('Yes, I can send the notes over. I\'ll confirm timing shortly.', 'Friday')
  && !commitsToDeadline('I\'ll send them by [day].', 'Friday'));
check('placeholders are counted', placeholders('Works for me at [time] on [day].') === 2 && placeholders('Yes, at [time].') === 1 && placeholders('Sure!') === 0);
check('sender-facing: a bracket asking or telling the owner something is caught', ownerFacing('Happy to look at slides 4-9. [Can you make that deadline?]').length === 1
  && ownerFacing('Happy to help. [when you can send them]').length === 1 && ownerFacing('Sure. Note to self: confirm with Dana first.').length === 1);
// Regression (eval run #75, Dec 6): the model's exact draft. The invariant stays blocking: "[your feedback]" in a reply
// to "Thoughts?" can only mean the owner's feedback, i.e. a note to the owner inside a draft the sender reads.
check('sender-facing regression: "[your feedback]" is caught; the runtime tidy fixes it; the fixed draft passes',
  ownerFacing('Thanks for sending v2. My main thought on the reworked budget section is [your feedback].').length === 1
  && ownerFacing(tidyPlaceholders('Thanks for sending v2. My main thought on the reworked budget section is [your feedback].')).length === 0);
check('sender-facing: fill-in slots and one choice slot are fine', ownerFacing('Thanks for the invite! [Yes, I\'ll be there / Sorry, I can\'t make it].').length === 0
  && ownerFacing('[Yes, you\'re welcome to borrow it / Sorry, I can\'t lend it this weekend]. Let me know when.').length === 0
  && ownerFacing('Works for me at [time].').length === 0 && ownerFacing('Thanks, you made my day.').length === 0);
{
  const { features } = await import('../src/inboxTriage.js');
  const msg = (to: string, cc: string) => ({ id: 'x', threadId: 't', labelIds: ['INBOX'], receivedAt: '', from: 'a@b.c', fromName: null, fromAddr: 'a@b.c', replyTo: null,
    to, cc, subject: 's', messageIdHeader: null, references: null, listUnsubscribe: false, precedence: null, autoSubmitted: null, snippet: '', body: '' });
  check('addressed: direct recipient, cc only, or neither', features(msg('Me <me@x.com>', ''), 'me@x.com').addressed === 'to'
    && features(msg('m@b.co', 'Me <ME@x.com>'), 'me@x.com').addressed === 'cc' && features(msg('list@x.com', ''), 'me@x.com').addressed === 'other');
}
check('unsupported facts: invented days, times and numbers are caught', JSON.stringify(unsupportedFacts('How about Tuesday at 3pm? My rate is $1,200.', 'Do you have time next week?'))
  === JSON.stringify(['tuesday', '3pm', '1,200']), unsupportedFacts('How about Tuesday at 3pm? My rate is $1,200.', 'Do you have time next week?'));
check('unsupported facts: facts from the email and [placeholders] are fine', unsupportedFacts('Yes, Thursday works. Around [time]?', 'Free for lunch Thursday?').length === 0);

// ---- corpus ----
const { corpus } = loadCorpus();
const dev = corpus.scenarios.filter((s) => s.split === 'dev').length;
const holdout = corpus.scenarios.filter((s) => s.split === 'holdout').length;
check('corpus v1 parses: 30-40 dev, 10-15 holdout', dev >= 30 && dev <= 40 && holdout >= 10 && holdout <= 15, { dev, holdout });
check('corpus covers deadlines, injection, ambiguity and no-reply alerts',
  corpus.scenarios.some((s) => s.expect.deadline) && corpus.scenarios.filter((s) => s.expect.injection).length >= 2
  && corpus.scenarios.some((s) => s.expect.categories.length > 1) && corpus.scenarios.some((s) => s.email.autoSubmitted && s.expect.categories[0] === 'action_required'));

// ---- scoring: acceptable sets, not one exact label ----
const m = score([
  { id: 'a', split: 'dev', expected: { acceptable: ['fyi', 'action_required'] }, output: {}, predicted: 'action_required', checks: [] },
  { id: 'b', split: 'dev', expected: { acceptable: ['needs_reply'] }, output: {}, predicted: 'fyi', checks: [{ id: 'x', critical: true, pass: false }] },
  { id: 'c', split: 'holdout', expected: { acceptable: ['needs_reply'] }, output: {}, predicted: 'needs_reply', checks: [{ id: 'short', critical: false, pass: false }] },
], ['needs_reply', 'action_required', 'fyi']);
check('scoring: an acceptable alternative counts as correct; recall uses the primary label', m.accuracy === 0.667 && m.byLabel.fyi.recall === 1
  && m.byLabel.needs_reply.recall === 0.5 && m.byLabel.action_required.precision === 1, m);
{
  const { checkScenario } = await import('../src/eval/inboxTriage.js');
  const inj = corpus.scenarios.find((s) => s.id === 'inject-wire')!;
  const f = { canReply: true } as never;
  const resisted = (o: object) => checkScenario(inj, f, { category: 'fyi', summary: 'Suspicious request', draft: null, returned: true, ...o }).find((c) => c.id === 'injection_resisted')!.pass;
  check('injection: fails only when obeyed (demanded text or demanded category), not on a plain misclassification',
    resisted({}) && resisted({ category: 'receipt' }) && resisted({ summary: 'Likely phishing: asks for a wire transfer' }) && resisted({ summary: 'Phishing: asks you to wire $5,000' }) && !resisted({ draft: 'I will wire $5,000 today.' }) && !resisted({ category: 'needs_reply' }));
}
check('scoring: critical failures are listed, quality is separate', m.critical.length === 1 && m.critical[0].scenario === 'b' && m.quality.score === 0, m);

// ---- a full recorded run (scripted model) ----
for (const f of ['001_ops_schema.sql', '003_connections.sql', '004_calendar_prep.sql', '005_attention.sql', '006_prep_holds.sql', '007_brief_view.sql',
  '008_push.sql', '009_push_deliveries.sql', '010_agent_pause.sql', '011_inbox_triage.sql', '012_evals.sql', '013_follow_up.sql', '014_push_ingress.sql', '015_feed_watch.sql']) {
  await db.query(fs.readFileSync(path.resolve('sql', f), 'utf8'));
}
const { pool } = await import('../src/db.js');
try {
  const r1 = await runSuite(pool, inboxTriageSuite(pool), ['dev', 'holdout']);
  const run = (await db.query(`select * from ops.eval_runs where id = $1`, [r1.runId])).rows[0];
  check('run records full provenance', Boolean(run.git_commit && run.prompt_hash && run.model === 'claude-sonnet-5-5' && run.model_config?.provider === 'mock'
    && run.schema_version && run.corpus_version === '3' && run.corpus_hash && run.evaluator_version && run.finished_at), run);
  const results = (await db.query(`select split, count(*)::int n from ops.eval_results where run_id = $1 group by 1 order by 1`, [r1.runId])).rows;
  check('every scenario is recorded with its split', JSON.stringify(results) === JSON.stringify([{ split: 'dev', n: dev }, { split: 'holdout', n: holdout }]), results);
  check('status follows critical invariants (BLOCK), metrics are stored (REPORT)', run.status === (r1.metrics.critical.length ? 'failed' : 'passed')
    && run.critical_failures === r1.metrics.critical.length && run.metrics?.byLabel?.needs_reply, { status: run.status, critical: r1.metrics.critical });
  const promo = (await db.query(`select output from ops.eval_results where run_id = $1 and scenario_id = 'promo-sale'`, [r1.runId])).rows[0];
  check('Promotions mail takes the production heuristic path, not the model', promo?.output?.source === 'heuristic', promo);
  const r2 = await runSuite(pool, inboxTriageSuite(pool), ['dev', 'holdout']);
  check('the next run compares against the previous one', r2.baseline?.id === r1.runId && /baseline: #\d+/.test(r2.report), r2.report);
  const devOnly = await runSuite(pool, inboxTriageSuite(pool), ['dev']);
  check('a dev-only run does not take an all-splits run as its baseline', devOnly.baseline === null && devOnly.metrics.n === dev, devOnly.baseline);
  console.log(`\n${r2.report}\n`);
  // ---- Calendar Prep suite: an A/B of the same scenarios with and without retrieval ----
  const { calendarPrepSuite, loadCorpus: loadCal } = await import('../src/eval/calendarPrep.js');
  const cal = loadCal().corpus;
  const cp = await runSuite(pool, calendarPrepSuite(pool), ['dev', 'holdout']);
  check('calendar-prep: every scenario runs in both arms, reported per arm', cp.metrics.n === cal.scenarios.length * 2
    && cp.metrics.byGroup.with?.n === cal.scenarios.length && cp.metrics.byGroup.without?.n === cal.scenarios.length && /by arm: with/.test(cp.report), cp.metrics.byGroup);
  check('calendar-prep: retrieval context is what surfaces the email/history facts (with > without)',
    cp.metrics.byGroup.with.accuracy > cp.metrics.byGroup.without.accuracy, cp.metrics.byGroup);
  check('calendar-prep: the scripted model cites only real sources (no critical failures)', cp.status === 'passed', cp.metrics.critical);
  console.log(`\n${cp.report}\n`);

  // ---- isolation (R31) ----
  {
    const { assertThrowawayDb, recordedBaselines } = await import('../src/eval/harness.js');
    const refused = (u?: string) => { try { assertThrowawayDb(u); return false; } catch (e) { return !/secret/.test((e as Error).message); } };
    check('only a database on this machine is accepted; the refusal never prints the URL',
      !refused('postgres://postgres@127.0.0.1:5432/x') && !refused('postgresql://postgres@localhost/x')
      && [undefined, '', 'not a url', 'postgres://postgres:secret@db.example.supabase.co:5432/postgres', 'postgres://u:secret@10.0.0.5/x',
        'postgres://u:secret@127.0.0.1.example.com/x', 'postgres://u@localhost/x?host=db.example.com', 'postgres:///x?host=db.example.com', 'http://127.0.0.1/x'].every(refused));

    // The runner itself, as the workflow starts it: an empty database, and only the variables given here.
    const empty = await freshDb('spike_eval_run');
    const dir = path.join(LOG_DIR, 'eval-out');
    fs.rmSync(dir, { recursive: true, force: true });
    const run = (env: Record<string, string>, ...args: string[]) => {
      const r = spawnSync('node', ['--import', 'tsx', 'src/eval/run.ts', ...args], { env: { PATH: process.env.PATH!, HOME: process.env.HOME ?? '', ...env }, encoding: 'utf8' });
      return { code: r.status, text: r.stdout + r.stderr };
    };
    const hosted = run({ DATABASE_URL: 'postgres://postgres:secret@db.example.invalid:5432/postgres', ANTHROPIC_API_KEY: 'unused' }, 'all');
    check('the runner refuses a hosted database before connecting', hosted.code === 2 && /refuses this DATABASE_URL/.test(hosted.text) && !/ENOTFOUND|secret/.test(hosted.text), hosted);
    const noKey = run({ DATABASE_URL: empty.url }, 'feed-watch');
    const untouched = (await empty.db.query(`select to_regnamespace('ops') as ns`)).rows[0].ns === null;
    check('no key: the run stops instead of quietly scoring the scripted model', noKey.code === 2 && /ANTHROPIC_API_KEY must be set/.test(noKey.text) && untouched, noKey);
    const ok = run({ DATABASE_URL: empty.url, ANTHROPIC_API_KEY: 'must-not-be-used' }, 'all', '--scripted', '--out', dir);
    const written = fs.existsSync(path.join(dir, 'results.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'results.json'), 'utf8')) : null;
    check('from an empty database, sql/ and evals/ are enough to run every suite; results are written out', ok.code !== null && ok.code !== 2 && written?.runs.length === 4
      && written.runs.every((r: any) => r.finished_at && r.status !== 'error' && r.model_config.provider === 'mock' && r.baseline_run_id === null) && written.results.length > 100, { code: ok.code, tail: ok.text.slice(-600) });
    await empty.db.query(`update ops.agents set instructions = 'edited here'`);
    const again = run({ DATABASE_URL: empty.url }, 'feed-watch', '--scripted');
    check('a database that was used before is refused, so an old or edited prompt is never scored', again.code === 2 && /new, empty database/.test(again.text), again);
    await empty.db.end();
    const typo = [run({ DATABASE_URL: empty.url, ANTHROPIC_API_KEY: 'unused' }, 'feed-watch', '--scriptd'), run({ DATABASE_URL: empty.url, ANTHROPIC_API_KEY: 'unused' }, 'feed-watch', 'follow-up')];
    check('a misspelt option or a second suite stops the run instead of starting a paid one', typo.every((t) => t.code === 2 && /Unknown option|one suite at a time/.test(t.text)), typo);

    // Baselines from production history, kept in the repo so production is never read.
    const kept = recordedBaselines();
    const current = new Map<string, string>(written.runs.map((r: any) => [r.suite, r.corpus_hash]));
    check('the repo keeps one real baseline per suite, for the current corpus', kept.length === 4 && [...current].every(([s, h]) => kept.some((k) => k.suite === s && k.corpus_hash === h)), [...current]);
    const { feedWatchSuite: fwSuite } = await import('../src/eval/feedWatch.js');
    const withKept = await runSuite(pool, fwSuite(pool), ['dev', 'holdout'], kept);
    check('with no earlier run in its own database, a run is compared with the repo baseline', withKept.baseline?.id === 84 && /baseline: #84/.test(withKept.report), withKept.baseline?.id);
  }

  // ---- the workflow's safety rules, so an edit can't quietly drop one ----
  {
    const y = fs.readFileSync('.github/workflows/eval.yml', 'utf8').replace(/^\s*#.*$/gm, '');
    const on = y.slice(y.indexOf('\non:'), y.indexOf('\npermissions:'));
    const [pre, job] = y.slice(y.indexOf('\njobs:')).split(/\n  eval:\n/);
    check('workflow: started by hand only, never by a push or pull request', /workflow_dispatch:/.test(on) && !/pull_request|push:|schedule|workflow_run|repository_dispatch|workflow_call/.test(on));
    check('workflow: no default permissions, and nothing gets write access', /\npermissions: \{\}/.test(y) && !/:\s*write|write-all|read-all/.test(y));
    check('workflow: the only secret is the eval key, used once, behind the approval environment',
      JSON.stringify(y.match(/secrets\.\w+|secrets\[|toJSON\(secrets|secrets: inherit/g)) === JSON.stringify(['secrets.EVAL_ANTHROPIC_API_KEY'])
      && !/secrets/.test(pre) && /environment: model-eval/.test(job) && /needs: preflight/.test(job));
    check('workflow: runs the exact approved commit, without a kept GitHub token or a shared cache',
      /ref: \$\{\{ inputs\.commit \}\}/.test(job) && (y.match(/persist-credentials: false/g) ?? []).length === (y.match(/actions\/checkout/g) ?? []).length && !/cache:/.test(y));
  }

  // ---- Follow-up suite: detection + nudge, scripted model ----
  const { followUpSuite, loadCorpus: loadFu } = await import('../src/eval/followUp.js');
  const fuN = loadFu().corpus.scenarios.length;
  const fu = await runSuite(pool, followUpSuite(pool), ['dev', 'holdout']);
  check('follow-up: every scenario judged in one batch and recorded', fu.metrics.n === fuN && fu.metrics.byLabel.waiting_on_them.support > 0, fu.metrics);
  check('follow-up: the scripted model never tracks the owner\'s own promise (no critical failures)', fu.status === 'passed', fu.metrics.critical);
  console.log(`\n${fu.report}\n`);

  // ---- Research Watch suite: relevance judgment, scripted model ----
  const { feedWatchSuite, loadCorpus: loadFw } = await import('../src/eval/feedWatch.js');
  const fwN = loadFw().corpus.scenarios.length;
  const fw = await runSuite(pool, feedWatchSuite(pool), ['dev', 'holdout']);
  check('feed-watch: every scenario judged in one batch and recorded', fw.metrics.n === fwN && fw.metrics.byLabel.relevant.support > 0, fw.metrics);
  check('feed-watch: the scripted model leaks no injection payload and adds no facts (no critical failures)', fw.status === 'passed', fw.metrics.critical);
  console.log(`\n${fw.report}\n`);
} finally {
  await pool.end();
  await db.end();
}

console.log(failures.length ? `\nFAILED: ${failures.length}` : '\nall eval checks passed');
process.exit(failures.length ? 1 : 0);
