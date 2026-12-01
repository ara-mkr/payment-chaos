// The payment processor: the system under test.
//
// It takes charge and refund requests from clients, moves money through the
// bank, keeps a double-entry ledger, and notifies the merchant with webhooks.
//
// The safe design, in one sentence: write down what you are about to do
// before you do it, give the bank a reference that never changes, and run a
// background job that finishes anything left half done.

import { SimNode, Sim, TIMEOUT, money } from './sim.ts';
import type { Bugs } from './bugs.ts';

export type ChargeStatus = 'pending' | 'succeeded' | 'failed';
export type RefundStatus = 'pending' | 'succeeded' | 'failed' | 'rejected';

export type Charge = {
  id: string;
  key: string;
  customer: string;
  amount: number;
  status: ChargeStatus;
  bankRef: string;
  createdAt: number;
  refunded: number; // succeeded refunds
  reserved: number; // refunds in flight
};

export type Refund = {
  id: string;
  key: string;
  chargeId: string;
  amount: number;
  status: RefundStatus;
  bankRef: string;
  createdAt: number;
  reason?: string;
};

export type Entry = { tx: string; account: string; delta: number };
export type WebhookEvent = { id: string; type: string; objectId: string; amount: number; delivered: boolean };

const BANK_TIMEOUT = 80;
const BANK_ATTEMPTS = 3;
const RECONCILE_AFTER = 400; // only touch pending items older than this

export class Processor extends SimNode {
  bugs: Bugs;

  // durable state
  nextId = 1;
  charges = new Map<string, Charge>();
  chargeByKey = new Map<string, string>();
  refunds = new Map<string, Refund>();
  refundByKey = new Map<string, string>();
  ledger: Entry[] = [];
  outbox: WebhookEvent[] = [];

  constructor(sim: Sim, bugs: Bugs) {
    super(sim, 'processor');
    this.bugs = bugs;
  }

  boot(): void {
    this.reconcileLoop();
    this.webhookLoop();
  }

  async handle(method: string, body: any): Promise<any> {
    if (method === 'createCharge') return this.createCharge(body.key, body.customer, body.amount);
    if (method === 'refund') return this.refund(body.key, body.chargeId, body.amount);
    throw new Error(`processor: unknown method ${method}`);
  }

  // ---------- charges ----------

  async createCharge(key: string, customer: string, amount: number): Promise<any> {
    if (!this.bugs.has('no-idempotency')) {
      const existing = this.chargeByKey.get(key);
      if (existing) return chargeView(this.charges.get(existing)!);
    }

    if (this.bugs.has('racy-idempotency')) {
      // Looks harmless: a quick fraud check before saving. But the key was
      // checked above and is not saved until below, and this await lets a
      // concurrent request with the same key slip through the gap.
      await this.sim.sleep(this, 5);
    }

    if (this.bugs.has('bank-before-save')) return this.createChargeBankFirst(key, customer, amount);

    // Save the intent first. From here on, a crash cannot lose this charge,
    // and any retry with the same key finds it.
    const id = `ch_${this.nextId++}`;
    const charge: Charge = {
      id,
      key,
      customer,
      amount,
      status: 'pending',
      bankRef: `bank_${id}`,
      createdAt: this.sim.now,
      refunded: 0,
      reserved: 0,
    };
    this.charges.set(id, charge);
    this.chargeByKey.set(key, id);
    this.log(`${id} pending (key ${key}, ${customer}, ${money(amount)})`);

    for (let attempt = 1; attempt <= BANK_ATTEMPTS; attempt++) {
      if (this.bugs.has('fresh-bank-ref')) charge.bankRef = `bank_${id}_try${attempt}`;
      const r = await this.sim.call(this, 'bank', 'charge', { ref: charge.bankRef, customer, amount }, BANK_TIMEOUT);
      if (r !== TIMEOUT) {
        this.settleCharge(charge, r.status === 'approved', 'bank reply');
        return chargeView(charge);
      }
      this.log(`${id} bank timeout on attempt ${attempt}`);
    }
    // Unknown outcome. Leave it pending. The reconciler will find out.
    return chargeView(charge);
  }

  // BUGGY variant: money moves before anything is written down.
  async createChargeBankFirst(key: string, customer: string, amount: number): Promise<any> {
    const id = `ch_${this.nextId++}`;
    const bankRef = `bank_${id}`;
    const r = await this.sim.call(this, 'bank', 'charge', { ref: bankRef, customer, amount }, BANK_TIMEOUT);
    const charge: Charge = {
      id,
      key,
      customer,
      amount,
      status: 'pending',
      bankRef,
      createdAt: this.sim.now,
      refunded: 0,
      reserved: 0,
    };
    this.charges.set(id, charge);
    this.chargeByKey.set(key, id);
    this.settleCharge(charge, r !== TIMEOUT && r.status === 'approved', 'bank-first');
    return chargeView(charge);
  }

  // Move a pending charge to its final state. Safe to call more than once.
  settleCharge(charge: Charge, approved: boolean, why: string): void {
    if (charge.status !== 'pending') return;
    if (approved) {
      charge.status = 'succeeded';
      const fee = Math.round(charge.amount * 0.029) + 30;
      this.post(charge.id, [
        ['card_network', -charge.amount],
        ['merchant', charge.amount - fee],
        ['platform_fees', fee],
      ]);
      this.outbox.push({
        id: `evt_${charge.id}_succeeded`,
        type: 'charge.succeeded',
        objectId: charge.id,
        amount: charge.amount,
        delivered: false,
      });
    } else {
      charge.status = 'failed';
    }
    this.log(`${charge.id} ${charge.status} (${why})`);
  }

  // ---------- refunds ----------

  async refund(key: string, chargeId: string, amount: number): Promise<any> {
    const existing = this.refundByKey.get(key);
    if (existing) return refundView(this.refunds.get(existing)!);

    const charge = this.charges.get(chargeId);

    if (this.bugs.has('refund-race') && charge && charge.status === 'succeeded') {
      return this.refundCheckThenAct(key, charge, amount);
    }

    const id = `re_${this.nextId++}`;
    const rf: Refund = {
      id,
      key,
      chargeId,
      amount,
      status: 'pending',
      bankRef: `bank_${id}`,
      createdAt: this.sim.now,
    };

    // Rejections are saved under the key too. Otherwise a retry could get a
    // different answer later, after the balance changes.
    if (!charge || charge.status !== 'succeeded') {
      return this.reject(rf, 'charge is not refundable');
    }
    if (amount > charge.amount - charge.refunded - charge.reserved) {
      return this.reject(rf, 'exceeds refundable balance');
    }

    // Reserve the amount in the same atomic step as the check.
    charge.reserved += amount;
    this.refunds.set(id, rf);
    this.refundByKey.set(key, id);
    this.log(`${id} pending for ${chargeId} ${money(amount)}`);

    for (let attempt = 1; attempt <= BANK_ATTEMPTS; attempt++) {
      const r = await this.sim.call(
        this,
        'bank',
        'refund',
        { ref: rf.bankRef, chargeRef: charge.bankRef, amount },
        BANK_TIMEOUT,
      );
      if (r !== TIMEOUT) {
        this.settleRefund(rf, r.status === 'approved', 'bank reply');
        return refundView(rf);
      }
    }
    return refundView(rf);
  }

  reject(rf: Refund, reason: string): any {
    rf.status = 'rejected';
    rf.reason = reason;
    this.refunds.set(rf.id, rf);
    this.refundByKey.set(rf.key, rf.id);
    this.log(`${rf.id} rejected: ${reason}`);
    return refundView(rf);
  }

  // BUGGY variant: check, then await, then act.
  async refundCheckThenAct(key: string, charge: Charge, amount: number): Promise<any> {
    const id = `re_${this.nextId++}`;
    const rf: Refund = { id, key, chargeId: charge.id, amount, status: 'pending', bankRef: `bank_${id}`, createdAt: this.sim.now };
    if (amount > charge.amount - charge.refunded) return this.reject(rf, 'exceeds refundable balance');
    const r = await this.sim.call(this, 'bank', 'refund', { ref: rf.bankRef, chargeRef: charge.bankRef, amount }, BANK_TIMEOUT);
    this.refunds.set(id, rf);
    this.refundByKey.set(key, id);
    charge.reserved += amount;
    this.settleRefund(rf, r !== TIMEOUT && r.status === 'approved', 'check-then-act');
    return refundView(rf);
  }

  settleRefund(rf: Refund, approved: boolean, why: string): void {
    if (rf.status !== 'pending') return;
    const charge = this.charges.get(rf.chargeId)!;
    charge.reserved -= rf.amount;
    if (approved) {
      rf.status = 'succeeded';
      charge.refunded += rf.amount;
      this.post(rf.id, [
        ['merchant', -rf.amount],
        ['card_network', rf.amount],
      ]);
      this.outbox.push({ id: `evt_${rf.id}_succeeded`, type: 'refund.succeeded', objectId: rf.id, amount: rf.amount, delivered: false });
    } else {
      rf.status = 'failed';
    }
    this.log(`${rf.id} ${rf.status} (${why})`);
  }

  // ---------- ledger ----------

  post(tx: string, lines: [string, number][]): void {
    for (const [account, delta] of lines) this.ledger.push({ tx, account, delta });
  }

  // ---------- background jobs ----------

  // Finds charges and refunds stuck in pending and asks the bank what really
  // happened. Runs forever, and restarts after a crash.
  async reconcileLoop(): Promise<void> {
    for (;;) {
      await this.sim.sleep(this, 100);
      if (this.bugs.has('no-reconciler')) continue;

      for (const charge of [...this.charges.values()]) {
        if (charge.status !== 'pending' || this.sim.now - charge.createdAt < RECONCILE_AFTER) continue;
        if (this.bugs.has('lookup-no-tombstone')) {
          const r = await this.sim.call(this, 'bank', 'lookupCharge', { ref: charge.bankRef }, BANK_TIMEOUT);
          if (r === TIMEOUT) continue;
          this.settleCharge(charge, r.status === 'approved', `reconciler lookup: ${r.status}`);
        } else {
          const r = await this.sim.call(this, 'bank', 'resolveCharge', { ref: charge.bankRef }, BANK_TIMEOUT);
          if (r === TIMEOUT) continue;
          this.settleCharge(charge, r.status === 'approved', `reconciler: ${r.status}`);
        }
      }

      for (const rf of [...this.refunds.values()]) {
        if (rf.status !== 'pending' || this.sim.now - rf.createdAt < RECONCILE_AFTER) continue;
        const r = await this.sim.call(this, 'bank', 'resolveRefund', { ref: rf.bankRef }, BANK_TIMEOUT);
        if (r === TIMEOUT) continue;
        this.settleRefund(rf, r.status === 'approved', `reconciler: ${r.status}`);
      }
    }
  }

  // Transactional outbox: events are written in the same step as the state
  // change, then delivered here until the merchant acknowledges them.
  // Delivery is at least once, so the merchant must dedupe.
  async webhookLoop(): Promise<void> {
    for (;;) {
      await this.sim.sleep(this, 50);
      for (const ev of this.outbox) {
        if (ev.delivered) continue;
        const r = await this.sim.call(this, 'merchant', 'webhook', ev, 100);
        if (r !== TIMEOUT && r.ok) ev.delivered = true;
      }
    }
  }
}

function chargeView(c: Charge) {
  return { chargeId: c.id, status: c.status, amount: c.amount };
}

function refundView(r: Refund) {
  return { refundId: r.id, chargeId: r.chargeId, status: r.status, amount: r.amount, reason: r.reason };
}
