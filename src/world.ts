// Builds one simulated world from a seed, runs a workload under chaos, heals
// everything, lets the system recover, then runs the checker.

import { Sim, SimNode } from './sim.ts';
import { Bank } from './bank.ts';
import { Processor } from './processor.ts';
import { Merchant } from './merchant.ts';
import { Client, type Op } from './client.ts';
import { check, type Violation } from './checker.ts';
import type { Bugs } from './bugs.ts';

export type RunResult = {
  seed: number;
  violations: Violation[];
  trace: string[];
  stats: Sim['stats'];
  charges: number;
  succeeded: number;
  refunds: number;
};

export type RunOptions = {
  clients?: number;
  opsPerClient?: number;
  trace?: boolean;
};

export async function simulate(seed: number, bugs: Bugs, opts: RunOptions = {}): Promise<RunResult> {
  const sim = new Sim(seed);
  sim.tracing = opts.trace ?? false;
  const rng = sim.rng;

  const customers = new Map<string, number>();
  for (let i = 1; i <= 6; i++) customers.set(`cus_${i}`, rng.int(5_000, 200_000));

  const bank = new Bank(sim, customers);
  const processor = new Processor(sim, bugs);
  const merchant = new Merchant(sim, bugs);
  const history: Op[] = [];
  const clients: Client[] = [];
  for (let i = 1; i <= (opts.clients ?? 6); i++) clients.push(new Client(sim, `client${i}`, [...customers.keys()], history));

  // Phase 1: workload under chaos.
  sim.faults = { drop: 0.05, dup: 0.05, slow: 0.03 };
  processor.boot();

  let workloadDone = false;
  Promise.all(clients.map((c) => c.runWorkload(opts.opsPerClient ?? 20))).then(() => {
    workloadDone = true;
  });
  nemesis(sim, [processor, processor, bank, merchant], () => workloadDone);

  while (!workloadDone && sim.now < 60_000) await sim.run(sim.now + 250);

  // Phase 2: heal. Fix the network, bring everything back up, let background
  // jobs finish. A correct system must converge to a consistent state.
  sim.log('world', '=== healing: network fixed, all nodes restarted ===');
  sim.faults = { drop: 0, dup: 0, slow: 0 };
  for (const node of [processor, bank, merchant]) sim.restart(node);
  await sim.run(sim.now + 6_000);

  const violations = check(processor, bank, merchant, history);
  const charges = [...processor.charges.values()];
  return {
    seed,
    violations,
    trace: sim.trace,
    stats: sim.stats,
    charges: charges.length,
    succeeded: charges.filter((c) => c.status === 'succeeded').length,
    refunds: processor.refunds.size,
  };
}

// The nemesis crashes services at random moments and restarts them later.
async function nemesis(sim: Sim, targets: SimNode[], stop: () => boolean): Promise<void> {
  const self = new SimNode(sim, 'nemesis');
  while (!stop()) {
    await sim.sleep(self, sim.rng.int(150, 600));
    if (stop()) return;
    const victim = sim.rng.pick(targets);
    sim.crash(victim);
    await sim.sleep(self, sim.rng.int(20, 300));
    sim.restart(victim);
  }
}
