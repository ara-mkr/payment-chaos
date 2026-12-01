// A fake card network / issuing bank. It holds customer balances and is the
// source of truth for whether money actually moved.
//
// Every request carries a reference. The bank is idempotent on that
// reference: the same ref twice returns the first result instead of charging
// again. This is the contract real payment networks give you, and the
// processor is only safe if it uses it correctly.

import { SimNode, Sim, money } from './sim.ts';

export type BankStatus = 'approved' | 'declined' | 'voided' | 'not_found';
export type BankCharge = { ref: string; customer: string; amount: number; status: BankStatus };
export type BankRefund = { ref: string; chargeRef: string; amount: number; status: BankStatus };

export class Bank extends SimNode {
  // durable state
  balances = new Map<string, number>();
  initialBalances = new Map<string, number>();
  charges = new Map<string, BankCharge>();
  refunds = new Map<string, BankRefund>();

  constructor(sim: Sim, customers: Map<string, number>) {
    super(sim, 'bank');
    for (const [c, bal] of customers) {
      this.balances.set(c, bal);
      this.initialBalances.set(c, bal);
    }
  }

  async handle(method: string, body: any): Promise<any> {
    switch (method) {
      case 'charge':
        return this.charge(body.ref, body.customer, body.amount);
      case 'refund':
        return this.refund(body.ref, body.chargeRef, body.amount);
      case 'lookupCharge':
        return this.charges.get(body.ref) ?? { ref: body.ref, status: 'not_found' };
      case 'resolveCharge':
        return this.resolveCharge(body.ref);
      case 'resolveRefund':
        return this.resolveRefund(body.ref);
    }
    throw new Error(`bank: unknown method ${method}`);
  }

  charge(ref: string, customer: string, amount: number): BankCharge {
    const existing = this.charges.get(ref);
    if (existing) {
      this.log(`replay ${ref} -> ${existing.status}`);
      return existing;
    }
    const bal = this.balances.get(customer) ?? 0;
    const status: BankStatus = bal >= amount ? 'approved' : 'declined';
    if (status === 'approved') this.balances.set(customer, bal - amount);
    const rec: BankCharge = { ref, customer, amount, status };
    this.charges.set(ref, rec);
    this.log(`${status} ${ref} ${customer} ${money(amount)}`);
    return rec;
  }

  // "What happened to this ref? If you have never seen it, void it so it can
  // never succeed later." The tombstone closes the race where a slow request
  // is still in the network while the processor gives up on it.
  resolveCharge(ref: string): BankCharge {
    const existing = this.charges.get(ref);
    if (existing) return existing;
    const tomb: BankCharge = { ref, customer: '', amount: 0, status: 'voided' };
    this.charges.set(ref, tomb);
    this.log(`voided unseen ref ${ref}`);
    return tomb;
  }

  refund(ref: string, chargeRef: string, amount: number): BankRefund {
    const existing = this.refunds.get(ref);
    if (existing) return existing;
    const ch = this.charges.get(chargeRef);
    let status: BankStatus = 'declined';
    if (ch && ch.status === 'approved') {
      // The bank does not enforce refund limits. Like a real network, it
      // trusts the processor to only refund what it should.
      status = 'approved';
      this.balances.set(ch.customer, (this.balances.get(ch.customer) ?? 0) + amount);
    }
    const rec: BankRefund = { ref, chargeRef, amount, status };
    this.refunds.set(ref, rec);
    this.log(`refund ${status} ${ref} for ${chargeRef} ${money(amount)}`);
    return rec;
  }

  resolveRefund(ref: string): BankRefund {
    const existing = this.refunds.get(ref);
    if (existing) return existing;
    const tomb: BankRefund = { ref, chargeRef: '', amount: 0, status: 'voided' };
    this.refunds.set(ref, tomb);
    this.log(`voided unseen refund ref ${ref}`);
    return tomb;
  }
}
