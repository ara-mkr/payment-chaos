// Simulated API clients. They behave like real integrations: they time out,
// retry with the same idempotency key, poll while a payment is pending, and
// sometimes fire the same request twice at once (a double-clicked Pay button).
// Every request and response is recorded so the checker can audit them.

import { SimNode, Sim, TIMEOUT } from './sim.ts';

export type Op = {
  client: string;
  kind: 'charge' | 'refund';
  method: string;
  key: string;
  request: any;
  responses: any[];
};

const CLIENT_TIMEOUT = 300;
const MAX_ATTEMPTS = 8;

export class Client extends SimNode {
  customers: string[];
  history: Op[];
  owned: { chargeId: string; amount: number }[] = [];
  n = 0;

  constructor(sim: Sim, id: string, customers: string[], history: Op[]) {
    super(sim, id);
    this.customers = customers;
    this.history = history;
  }

  async runWorkload(ops: number): Promise<void> {
    const rng = this.sim.rng;
    for (let i = 0; i < ops; i++) {
      await this.sim.sleep(this, rng.int(5, 80));
      if (this.owned.length > 0 && rng.chance(0.35)) await this.refundOp();
      else await this.chargeOp();
    }
  }

  newOp(kind: 'charge' | 'refund', method: string, request: any): Op {
    const key = `${this.id}-${++this.n}`;
    const op: Op = { client: this.id, kind, method, key, request: { ...request, key }, responses: [] };
    this.history.push(op);
    return op;
  }

  async chargeOp(): Promise<void> {
    const rng = this.sim.rng;
    const op = this.newOp('charge', 'createCharge', {
      customer: rng.pick(this.customers),
      amount: rng.int(100, 25000),
    });
    const doubleClick = rng.chance(0.15);
    const results = doubleClick ? await Promise.all([this.send(op), this.send(op)]) : [await this.send(op)];
    const ok = results.find((r) => r && r.status === 'succeeded');
    if (ok) this.owned.push({ chargeId: ok.chargeId, amount: op.request.amount });
  }

  async refundOp(): Promise<void> {
    const rng = this.sim.rng;
    const target = rng.pick(this.owned);
    if (rng.chance(0.35)) {
      // Two different people refund the same charge at the same moment.
      const amount = Math.ceil(target.amount * 0.6);
      const a = this.newOp('refund', 'refund', { chargeId: target.chargeId, amount });
      const b = this.newOp('refund', 'refund', { chargeId: target.chargeId, amount });
      await Promise.all([this.send(a), this.send(b)]);
    } else {
      const op = this.newOp('refund', 'refund', { chargeId: target.chargeId, amount: rng.int(1, target.amount) });
      await this.send(op);
    }
  }

  // Retry until we get a final answer or give up.
  async send(op: Op): Promise<any> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const r = await this.sim.call(this, 'processor', op.method, op.request, CLIENT_TIMEOUT);
      if (r === TIMEOUT) {
        op.responses.push({ status: 'timeout' });
        await this.sim.sleep(this, 50 + 50 * attempt);
        continue;
      }
      op.responses.push(r);
      if (r.status === 'pending') {
        await this.sim.sleep(this, 100 + 100 * attempt);
        continue;
      }
      return r;
    }
    return undefined;
  }
}
