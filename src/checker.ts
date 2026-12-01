// The checker. After a run, it looks at everything with a god's-eye view:
// the processor's database, the bank's records, the merchant's shipments, and
// every request and response the clients saw. Then it checks the rules a
// payment system must never break, no matter what failed along the way.

import type { Bank } from './bank.ts';
import type { Processor } from './processor.ts';
import type { Merchant } from './merchant.ts';
import type { Op } from './client.ts';
import { money } from './sim.ts';

export type Violation = { invariant: string; detail: string };

export const INVARIANTS: Record<string, string> = {
  LEDGER_BALANCED: 'Every ledger transaction sums to zero. Money is never created or destroyed.',
  ONE_CHARGE_PER_KEY: 'One idempotency key never produces more than one charge.',
  CONSISTENT_ANSWERS: 'Every final answer a client gets for the same key is identical.',
  ACKED_IS_DURABLE: 'If a client was told a payment succeeded, it stays succeeded.',
  NOTHING_STUCK: 'After recovery, no charge or refund is left pending.',
  REFUNDS_WITHIN_CHARGE: 'Total refunds never exceed the original charge.',
  BANK_AGREES: 'The bank and the processor agree on every cent that moved.',
  SHIPPED_EXACTLY_ONCE: 'Each successful charge ships exactly one order. Failed charges ship nothing.',
};

export function check(processor: Processor, bank: Bank, merchant: Merchant, history: Op[]): Violation[] {
  const v: Violation[] = [];
  const fail = (invariant: string, detail: string) => v.push({ invariant, detail });

  // LEDGER_BALANCED
  const perTx = new Map<string, number>();
  for (const e of processor.ledger) perTx.set(e.tx, (perTx.get(e.tx) ?? 0) + e.delta);
  for (const [tx, sum] of perTx) if (sum !== 0) fail('LEDGER_BALANCED', `${tx} is off by ${money(sum)}`);

  // ONE_CHARGE_PER_KEY
  const byKey = new Map<string, string[]>();
  for (const c of processor.charges.values()) byKey.set(c.key, [...(byKey.get(c.key) ?? []), c.id]);
  for (const [key, ids] of byKey) if (ids.length > 1) fail('ONE_CHARGE_PER_KEY', `key ${key} created ${ids.join(', ')}`);

  // CONSISTENT_ANSWERS and ACKED_IS_DURABLE
  for (const op of history) {
    const finals = op.responses.filter((r) => r.status !== 'pending' && r.status !== 'timeout');
    const ids = new Set(finals.map((r) => `${r.refundId ?? r.chargeId}:${r.status}`));
    if (ids.size > 1) fail('CONSISTENT_ANSWERS', `key ${op.key} got different answers: ${[...ids].join(' vs ')}`);

    for (const r of finals) {
      if (r.status !== 'succeeded') continue;
      const now = op.kind === 'charge' ? processor.charges.get(r.chargeId)?.status : processor.refunds.get(r.refundId)?.status;
      if (now !== 'succeeded') fail('ACKED_IS_DURABLE', `client was told ${r.refundId ?? r.chargeId} succeeded, now it is ${now}`);
    }
  }

  // NOTHING_STUCK
  for (const c of processor.charges.values()) if (c.status === 'pending') fail('NOTHING_STUCK', `${c.id} still pending`);
  for (const r of processor.refunds.values()) if (r.status === 'pending') fail('NOTHING_STUCK', `${r.id} still pending`);

  // REFUNDS_WITHIN_CHARGE
  const refundedPerCharge = new Map<string, number>();
  for (const r of processor.refunds.values()) {
    if (r.status === 'succeeded') refundedPerCharge.set(r.chargeId, (refundedPerCharge.get(r.chargeId) ?? 0) + r.amount);
  }
  for (const [chargeId, total] of refundedPerCharge) {
    const c = processor.charges.get(chargeId)!;
    if (total > c.amount) fail('REFUNDS_WITHIN_CHARGE', `${chargeId} charged ${money(c.amount)} but refunded ${money(total)}`);
  }

  // BANK_AGREES: match every approved bank record to a succeeded processor record, and back.
  const chargeByRef = new Map([...processor.charges.values()].map((c) => [c.bankRef, c]));
  for (const b of bank.charges.values()) {
    if (b.status !== 'approved') continue;
    const c = chargeByRef.get(b.ref);
    if (!c) fail('BANK_AGREES', `bank took ${money(b.amount)} from ${b.customer} (${b.ref}) and the processor has no charge for it`);
    else if (c.status !== 'succeeded') fail('BANK_AGREES', `bank took ${money(b.amount)} for ${c.id} but the processor marked it ${c.status}`);
  }
  for (const c of processor.charges.values()) {
    if (c.status !== 'succeeded') continue;
    const b = bank.charges.get(c.bankRef);
    if (!b || b.status !== 'approved') fail('BANK_AGREES', `processor says ${c.id} succeeded but the bank shows ${b?.status ?? 'nothing'}`);
  }
  const refundByRef = new Map([...processor.refunds.values()].map((r) => [r.bankRef, r]));
  for (const b of bank.refunds.values()) {
    if (b.status !== 'approved') continue;
    const r = refundByRef.get(b.ref);
    if (!r || r.status !== 'succeeded') fail('BANK_AGREES', `bank refunded ${money(b.amount)} (${b.ref}) but the processor shows ${r?.status ?? 'no refund'}`);
  }

  // SHIPPED_EXACTLY_ONCE
  for (const c of processor.charges.values()) {
    const shipped = merchant.shipments.get(c.id) ?? 0;
    if (c.status === 'succeeded' && shipped !== 1) fail('SHIPPED_EXACTLY_ONCE', `${c.id} shipped ${shipped} times`);
    if (c.status !== 'succeeded' && shipped > 0) fail('SHIPPED_EXACTLY_ONCE', `${c.id} is ${c.status} but shipped ${shipped} times`);
  }

  return v;
}
