// Eval runner: node --import tsx src/eval/run.ts <suite|all> [--split dev|holdout|all] [--scripted] [--out <dir>]
// Runs once against a throwaway local Postgres it fills from sql/, then exits. It never needs, and refuses, a hosted
// database. Real-model runs happen in GitHub Actions (.github/workflows/eval.yml) after the owner approves the commit.
//   --scripted  use the scripted model instead of a paid one (a missing key is otherwise an error, never a silent mock)
//   --out       also write every run and scenario result to <dir>/results.json
// Exit code: 0 passed, 1 a critical invariant failed (BLOCK), 2 an eval could not run.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pool } from '../db.js'; // lazy: nothing connects until the first query, after the guard below
import { assertThrowawayDb, buildSchema, recordedBaselines, runSuite, type Split, type Suite } from './harness.js';
import { inboxTriageSuite } from './inboxTriage.js';
import { calendarPrepSuite } from './calendarPrep.js';
import { followUpSuite } from './followUp.js';
import { feedWatchSuite } from './feedWatch.js';
import type pg from 'pg';

const SUITES: Record<string, (db: pg.Pool) => Suite> = {
  'inbox-triage': (db) => inboxTriageSuite(db),
  'calendar-prep': (db) => calendarPrepSuite(db),
  'follow-up': (db) => followUpSuite(db),
  'feed-watch': (db) => feedWatchSuite(db),
};

let code = 0;
try {
  // Strict: a misspelt option must stop the run, not start a different (paid) one.
  const { values: { split, scripted, out }, positionals: [name = 'all', ...extra] } = parseArgs({
    allowPositionals: true,
    options: { split: { type: 'string', default: 'all' }, scripted: { type: 'boolean', default: false }, out: { type: 'string' } },
  });
  if (extra.length) throw new Error(`one suite at a time, or all; got also: ${extra.join(' ')}`);
  assertThrowawayDb(process.env.DATABASE_URL);
  if (scripted) delete process.env.ANTHROPIC_API_KEY;
  else if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY must be set for a real-model eval (or pass --scripted)');
  if (!['all', 'dev', 'holdout'].includes(split)) throw new Error(`unknown split ${split}`);
  const splits: Split[] = split === 'all' ? ['dev', 'holdout'] : [split as Split];
  const names = name === 'all' ? Object.keys(SUITES) : [name];
  for (const n of names) if (!SUITES[n]) throw new Error(`unknown suite ${n}; have: ${Object.keys(SUITES).join(', ')}`);

  await buildSchema(pool);
  // Real scores are compared with real baselines only; the scripted model's scores mean nothing beside them.
  const baselines = scripted ? [] : recordedBaselines();
  for (const n of names) {
    try {
      const r = await runSuite(pool, SUITES[n](pool), splits, baselines);
      console.log(`${r.report}\n`);
      if (r.status !== 'passed') code = Math.max(code, 1);
    } catch (e) {
      console.error(`[eval] ${n} could not run:`, (e as Error).message);
      code = 2;
    }
  }
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    const { rows: runs } = await pool.query(`select * from ops.eval_runs order by id`);
    const { rows: results } = await pool.query(`select * from ops.eval_results order by run_id, scenario_id`);
    fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ runs, results }, null, 1));
  }
} catch (e) {
  console.error('[eval] could not run:', (e as Error).message);
  code = 2;
} finally {
  await pool.end();
}
process.exit(code);
