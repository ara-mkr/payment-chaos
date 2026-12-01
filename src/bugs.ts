// Planted bugs. Each one is a mistake a reasonable engineer could make when
// building a payment system. Turning one on lets you check that the chaos
// tester actually catches it. With all of them off, every invariant holds.

export const BUGS: Record<string, string> = {
  'no-idempotency': 'Ignores idempotency keys, so a retried request creates a second charge.',
  'racy-idempotency':
    'Checks the idempotency key, then awaits a fraud check before saving the charge. Two concurrent retries both pass the check.',
  'fresh-bank-ref':
    'Uses a new bank reference on each retry to the bank, so a retry after a lost reply charges the card twice.',
  'bank-before-save':
    'Calls the bank before saving the charge. A crash in between leaves money taken with no record of it.',
  'no-reconciler': 'Never resolves charges stuck in pending after a timeout or crash.',
  'lookup-no-tombstone':
    'Reconciler marks a charge failed when the bank has no record, but a delayed request can still reach the bank later and charge the card.',
  'refund-race':
    'Checks the refundable balance, then calls the bank, then records the refund. Two concurrent refunds can exceed the charge.',
  'webhook-no-dedupe': 'Merchant does not dedupe webhooks, so a redelivered event ships the order twice.',
};

export type Bugs = Set<string>;
