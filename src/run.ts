// Command line entry point.
//
//   node src/run.ts                         run 200 seeds against the correct system
//   node src/run.ts --seeds 1000            run more seeds
//   node src/run.ts --bug refund-race       turn on a planted bug
//   node src/run.ts --seed 42 --trace       replay one seed and print every event
//   node src/run.ts --hunt                  for each planted bug, find a seed that catches it
//   node src/run.ts --determinism           prove the same seed gives the same run

import { createHash } from 'node:crypto';
import { simulate, type RunResult } from './world.ts';
import { BUGS } from './bugs.ts';
import { INVARIANTS, type Violation } from './checker.ts';

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const value = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const bugs = new Set(args.flatMap((a, i) => (a === '--bug' ? [args[i + 1]] : [])));
for (const b of bugs) {
  if (!BUGS[b]) {
    console.error(`unknown bug "${b}". Options:\n  ${Object.keys(BUGS).join('\n  ')}`);
    process.exit(2);
  }
}

function summarize(vs: Violation[]): string[] {
  const groups = new Map<string, Violation[]>();
  for (const v of vs) groups.set(v.invariant, [...(groups.get(v.invariant) ?? []), v]);
  return [...groups].map(([inv, list]) => `  ${inv} x${list.length}: ${list[0].detail}`);
}

async function single(seed: number) {
  const r = await simulate(seed, bugs, { trace: flag('trace') });
  if (flag('trace')) console.log(r.trace.join('\n'));
  console.log(`\nseed ${seed}: ${r.charges} charges, ${r.refunds} refunds, ${r.stats.crashes} crashes, ${r.stats.dropped} lost and ${r.stats.duplicated} duplicated messages`);
  if (r.violations.length === 0) console.log('all invariants held');
  else console.log(`${r.violations.length} violations\n${summarize(r.violations).join('\n')}`);
  process.exitCode = r.violations.length ? 1 : 0;
}

async function many(count: number) {
  const label = bugs.size ? `with bug(s): ${[...bugs].join(', ')}` : 'correct system';
  console.log(`running ${count} seeds, ${label}`);
  const t0 = Date.now();
  let failed = 0;
  let charges = 0, crashes = 0, dropped = 0, duplicated = 0;
  const seen = new Map<string, number>();
  for (let seed = 1; seed <= count; seed++) {
    const r = await simulate(seed, bugs);
    charges += r.charges;
    crashes += r.stats.crashes;
    dropped += r.stats.dropped;
    duplicated += r.stats.duplicated;
    if (r.violations.length) {
      failed++;
      for (const v of new Set(r.violations.map((v) => v.invariant))) seen.set(v, (seen.get(v) ?? 0) + 1);
      if (failed <= 3) console.log(`seed ${seed} FAILED\n${summarize(r.violations).join('\n')}`);
    }
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n${count} seeds in ${secs}s: ${charges} charges, ${crashes} crashes, ${dropped} lost and ${duplicated} duplicated messages`);
  if (failed === 0) console.log('PASS: every invariant held on every seed');
  else {
    console.log(`FAIL: ${failed} of ${count} seeds broke an invariant`);
    for (const [inv, n] of seen) console.log(`  ${inv} on ${n} seeds`);
  }
  process.exitCode = failed ? 1 : 0;
}

async function hunt(maxSeeds: number) {
  console.log(`hunting each planted bug, up to ${maxSeeds} seeds each\n`);
  const rows: string[] = [];
  let missed = 0;
  for (const bug of Object.keys(BUGS)) {
    let found: RunResult | undefined;
    for (let seed = 1; seed <= maxSeeds && !found; seed++) {
      const r = await simulate(seed, new Set([bug]));
      if (r.violations.length) found = r;
    }
    if (found) {
      const invs = [...new Set(found.violations.map((v) => v.invariant))].join(', ');
      rows.push(`| ${bug} | ${found.seed} | ${invs} | ${found.violations[0].detail} |`);
      console.log(`caught ${bug} on seed ${found.seed}: ${invs}`);
    } else {
      missed++;
      rows.push(`| ${bug} | not found | | |`);
      console.log(`MISSED ${bug}`);
    }
  }
  console.log('\n| bug | first seed | invariants broken | example |\n|---|---|---|---|');
  console.log(rows.join('\n'));
  process.exitCode = missed ? 1 : 0;
}

async function determinism() {
  const hash = (r: RunResult) => createHash('sha256').update(r.trace.join('\n')).digest('hex').slice(0, 16);
  let ok = true;
  for (const seed of [1, 7, 42, 1337]) {
    const a = hash(await simulate(seed, bugs, { trace: true }));
    const b = hash(await simulate(seed, bugs, { trace: true }));
    console.log(`seed ${seed}: ${a} ${a === b ? '==' : '!='} ${b}`);
    ok &&= a === b;
  }
  console.log(ok ? 'deterministic: identical traces' : 'NOT deterministic');
  process.exitCode = ok ? 0 : 1;
}

if (flag('list')) {
  console.log('Invariants:');
  for (const [k, d] of Object.entries(INVARIANTS)) console.log(`  ${k}: ${d}`);
  console.log('\nPlanted bugs:');
  for (const [k, d] of Object.entries(BUGS)) console.log(`  ${k}: ${d}`);
} else if (flag('hunt')) await hunt(Number(value('seeds') ?? 300));
else if (flag('determinism')) await determinism();
else if (value('seed')) await single(Number(value('seed')));
else await many(Number(value('seeds') ?? 200));
