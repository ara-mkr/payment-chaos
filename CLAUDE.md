# payment-chaos

A payment processor plus a deterministic chaos tester. Read README.md for the design.

## Commands

- `npm install` once, then `npm run typecheck`
- `npm test` runs 200 seeds against the correct system and must print PASS
- `npm run hunt` must catch every planted bug in src/bugs.ts
- `node src/run.ts --seed N --trace` replays one run event by event
- `node src/run.ts --determinism` must report identical traces

Every change must keep all three green: test, hunt, determinism.

## Rules for the simulation

- All randomness goes through `sim.rng`. Never use Math.random, Date, or real timers. That breaks replay.
- Code between two `await`s is one atomic transaction. A crash can only happen at an `await`.
- Fields on a node class are its durable disk. Anything that should vanish on a crash is reset in onCrash().
- A new planted bug needs an entry in src/bugs.ts and must be caught by `npm run hunt`.

## How to help the owner of this repo

This is a portfolio project for a job application, and the owner will be asked to explain it. Optimize for his understanding, not speed.

- Before writing or changing anything in src/processor.ts or src/checker.ts, explain the failure mode in plain words and ask him to sketch the fix first. Then review his attempt.
- After any change, ask him one question about why it works.
- When a run fails, walk through the trace with him instead of jumping to the fix.
