// The merchant's server. It receives webhooks and ships an order when a charge
// succeeds. Webhooks arrive at least once, possibly twice, possibly out of
// order, so the merchant has to remember which events it already handled.

import { SimNode, Sim } from './sim.ts';
import type { Bugs } from './bugs.ts';

export class Merchant extends SimNode {
  bugs: Bugs;
  // durable state
  seenEvents = new Set<string>();
  shipments = new Map<string, number>(); // chargeId -> times shipped

  constructor(sim: Sim, bugs: Bugs) {
    super(sim, 'merchant');
    this.bugs = bugs;
  }

  async handle(method: string, ev: any): Promise<any> {
    if (method !== 'webhook') throw new Error(`merchant: unknown method ${method}`);
    if (!this.bugs.has('webhook-no-dedupe')) {
      if (this.seenEvents.has(ev.id)) return { ok: true };
      this.seenEvents.add(ev.id);
    }
    if (ev.type === 'charge.succeeded') {
      const n = (this.shipments.get(ev.objectId) ?? 0) + 1;
      this.shipments.set(ev.objectId, n);
      this.log(`shipped order for ${ev.objectId}${n > 1 ? ` (AGAIN, ${n} times)` : ''}`);
    }
    return { ok: true };
  }
}
