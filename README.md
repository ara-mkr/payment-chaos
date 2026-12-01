# payment-chaos

A small payment processor, and a deterministic chaos tester that tries to break it.

The processor takes charges and refunds, moves money through a bank, keeps a double-entry ledger, and sends webhooks to a merchant. The tester runs it inside a simulated world where the network loses, duplicates, and delays messages, and services crash at random moments. After every run, a checker audits every cent.

```
1000 seeds in 4.2s: 80260 charges, 13398 crashes, 45081 lost and 42797 duplicated messages
PASS: every invariant held on every seed
```

## The problem

When a payment request times out, you do not know if the money moved. The request might have been lost on the way. The bank might have charged the card and the reply got lost. Or the request might still be stuck somewhere in the network and arrive a second later.

If you retry, you might charge the customer twice. If you give up, you might keep their money without recording it. Every design decision in this project is about that one ambiguity.

## How it works

Everything runs in one process on a virtual clock. There are no real threads, sockets, or timers. Every random choice (message delays, which messages get lost, when a service crashes) comes from one seeded random number generator. So a seed fully determines a run, and any failure can be replayed exactly, event by event.

```
clients  ->  processor  ->  bank
                 |
                 v
              merchant (webhooks)
```

| Part | File | Role |
|---|---|---|
| Simulator | `src/sim.ts` | Virtual clock, event queue, faulty network, crashes |
| Bank | `src/bank.ts` | Holds customer balances. Idempotent on a reference per request |
| Processor | `src/processor.ts` | The system under test |
| Merchant | `src/merchant.ts` | Receives webhooks and ships orders |
| Clients | `src/client.ts` | Retry on timeout, poll while pending, double-click sometimes |
| Checker | `src/checker.ts` | Audits the final state against the invariants |
| World | `src/world.ts` | Runs workload under chaos, heals, lets the system recover |

Each run has two phases. First, clients send about 120 charges and refunds while the network loses 5% of messages, duplicates 5%, delays 3% by up to 1.5 seconds, and the nemesis crashes a service every few hundred milliseconds. Then the world heals: the network is fixed, every service restarts, and the background jobs get six seconds to clean up. A correct system has to end in a consistent state.

## Invariants

| Invariant | Rule |
|---|---|
| LEDGER_BALANCED | Every ledger transaction sums to zero. Money is never created or destroyed. |
| ONE_CHARGE_PER_KEY | One idempotency key never produces more than one charge. |
| CONSISTENT_ANSWERS | Every final answer a client gets for the same key is identical. |
| ACKED_IS_DURABLE | If a client was told a payment succeeded, it stays succeeded. |
| NOTHING_STUCK | After recovery, no charge or refund is left pending. |
| REFUNDS_WITHIN_CHARGE | Total refunds never exceed the original charge. |
| BANK_AGREES | The bank and the processor agree on every cent that moved. |
| SHIPPED_EXACTLY_ONCE | Each successful charge ships one order. Failed charges ship nothing. |

## The design that survives

1. **Write the intent before moving money.** A charge is saved as pending, with its idempotency key, before the bank is called. A crash after that point cannot lose it, and a retry finds it.
2. **Give the bank a reference that never changes.** Retries to the bank reuse the same reference, and the bank returns the first result instead of charging again.
3. **Reconcile with a tombstone.** A background job finds anything stuck in pending and asks the bank to resolve it. If the bank has never seen the reference, it voids it, so a slow request that arrives later cannot succeed.
4. **Check and reserve in one step.** A refund reserves its amount in the same atomic step that checks the balance.
5. **Store rejections under the key too.** Otherwise a retry could get a different answer after the balance changes.
6. **Transactional outbox for webhooks.** The event is written in the same step as the state change, delivered at least once, and the merchant dedupes by event id.

## Does the checker actually catch bugs?

A tester that never fails proves nothing. So the code contains planted bugs, each a mistake a reasonable engineer could make, switchable with `--bug`. `npm run hunt` turns each one on and searches seeds until the checker catches it.

| Bug | First seed | Invariants broken | Example |
|---|---|---|---|
| no-idempotency | 1 | ONE_CHARGE_PER_KEY, CONSISTENT_ANSWERS | key client2-1 created ch_2, ch_5 |
| racy-idempotency | 1 | ONE_CHARGE_PER_KEY, CONSISTENT_ANSWERS | key client2-1 created ch_2, ch_5 |
| fresh-bank-ref | 1 | BANK_AGREES | bank took $38.78 from cus_6 (bank_ch_4_try1) and the processor has no charge for it |
| bank-before-save | 1 | ONE_CHARGE_PER_KEY, CONSISTENT_ANSWERS, BANK_AGREES | key client2-1 created ch_2, ch_5 |
| no-reconciler | 1 | NOTHING_STUCK, BANK_AGREES | ch_16 still pending |
| lookup-no-tombstone | 6 | BANK_AGREES | bank took $59.24 for ch_17 but the processor marked it failed |
| refund-race | 1 | REFUNDS_WITHIN_CHARGE, BANK_AGREES | ch_4 charged $38.78 but refunded $46.54 |
| webhook-no-dedupe | 1 | SHIPPED_EXACTLY_ONCE | ch_1 shipped 2 times |

### The subtle one: lookup-no-tombstone

This is the bug most designs get wrong. Replay it with `node src/run.ts --bug lookup-no-tombstone --seed 6 --trace`:

```
   461ms  processor  ch_17 pending (key client6-2, cus_5, $59.24)
   867ms  processor  ch_17 failed (reconciler lookup: not_found)
   920ms  bank       approved bank_ch_17 cus_5 $59.24
```

The charge request to the bank got stuck in a slow network path. The reconciler asked the bank, the bank had no record, so the processor marked the charge failed. Fifty milliseconds later the slow request arrived and the bank took the customer's money. The customer was told the payment failed and was charged anyway.

Not found does not mean never will be. The fix is to make the lookup also void the reference, so the late request is declined.

## Running it

Requires Node 22.18 or newer. No dependencies to run.

```
npm test                                         # 200 seeds, correct system
node src/run.ts --seeds 1000                     # more seeds
node src/run.ts --bug refund-race                # turn on a planted bug
node src/run.ts --seed 42 --trace                # replay one run, every event
npm run hunt                                     # catch every planted bug
node src/run.ts --determinism                    # same seed, same trace hash
node src/run.ts --list                           # list invariants and bugs
```

## Limits

- The bank is trusted and never loses data. Real banks have their own failures.
- Storage is perfect. Crashes lose in-flight work but never committed data.
- The atomicity model is one synchronous block per transaction, which is simpler than a real database's isolation levels.
- Failing seeds are not shrunk to a minimal case yet.

## What's next

- Shrinking: automatically cut a failing run down to the fewest events that still break an invariant.
- Run the same processor against a real Postgres over HTTP, with fault injection in a proxy.
- Partial captures and disputes.
