// Deterministic simulation engine.
//
// Nothing here uses real time, real threads, or real randomness. There is a
// virtual clock and a queue of future events. Messages between services are
// events with a random delay, and the network can drop, duplicate, or badly
// delay them. Services can crash and restart. Because every choice comes from
// one seeded RNG, a seed fully determines a run, so any bug can be replayed.
//
// Atomicity model: a service's code runs without interruption between two
// `await`s. So each synchronous block behaves like one database transaction.
// A crash can only happen while a service is waiting on the network or a timer.

import { Rng } from './rng.ts';

export const TIMEOUT = Symbol('timeout');
export type Timeout = typeof TIMEOUT;

export type Faults = {
  drop: number; // chance a message is lost
  dup: number; // chance a message is delivered twice
  slow: number; // chance a message takes 200 to 1500 ms
};

type Ev = { at: number; seq: number; fn: () => void };

function before(x: Ev, y: Ev): boolean {
  return x.at < y.at || (x.at === y.at && x.seq < y.seq);
}

// Binary min-heap ordered by (time, insertion order).
class EventQueue {
  items: Ev[] = [];

  get size(): number {
    return this.items.length;
  }

  peek(): Ev | undefined {
    return this.items[0];
  }

  push(e: Ev): void {
    const a = this.items;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!before(a[i], a[p])) break;
      [a[i], a[p]] = [a[p], a[i]];
      i = p;
    }
  }

  pop(): Ev | undefined {
    const a = this.items;
    if (a.length === 0) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && before(a[l], a[m])) m = l;
        if (r < a.length && before(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

// A service in the simulation. Fields on a subclass are its durable disk,
// which survives crashes. Anything that should be lost on a crash gets reset
// in onCrash().
export class SimNode {
  id: string;
  sim: Sim;
  up = true;
  gen = 0; // bumps on every crash and restart, used to kill old async work

  constructor(sim: Sim, id: string) {
    this.sim = sim;
    this.id = id;
    sim.add(this);
  }

  async handle(_method: string, _body: any, _from: string): Promise<any> {
    throw new Error(`${this.id} has no handlers`);
  }

  boot(): void {}

  onCrash(): void {}

  log(msg: string): void {
    this.sim.log(this.id, msg);
  }
}

export class Sim {
  now = 0;
  seq = 0;
  rng: Rng;
  queue = new EventQueue();
  nodes = new Map<string, SimNode>();
  faults: Faults = { drop: 0, dup: 0, slow: 0 };
  tracing = false;
  trace: string[] = [];
  stats = { events: 0, messages: 0, dropped: 0, duplicated: 0, crashes: 0 };

  constructor(seed: number) {
    this.rng = new Rng(seed);
  }

  add(node: SimNode): void {
    this.nodes.set(node.id, node);
  }

  log(who: string, msg: string): void {
    if (this.tracing) this.trace.push(`${String(this.now).padStart(6)}ms  ${who.padEnd(10)} ${msg}`);
  }

  at(delayMs: number, fn: () => void): void {
    this.queue.push({ at: this.now + delayMs, seq: this.seq++, fn });
  }

  // Wait on the virtual clock. If the node crashes first, the promise never
  // resolves, so whatever code was waiting simply stops, like a killed process.
  sleep(node: SimNode, ms: number): Promise<void> {
    const g = node.gen;
    return new Promise((resolve) => {
      this.at(ms, () => {
        if (node.up && node.gen === g) resolve();
      });
    });
  }

  latency(): number {
    return this.rng.chance(this.faults.slow) ? this.rng.int(200, 1500) : this.rng.int(1, 15);
  }

  // Send one message across the faulty network.
  transmit(from: string, to: SimNode, label: string, deliver: () => void): void {
    this.stats.messages++;
    if (this.rng.chance(this.faults.drop)) {
      this.stats.dropped++;
      this.log(from, `x lost: ${label}`);
      return;
    }
    let copies = 1;
    if (this.rng.chance(this.faults.dup)) {
      copies = 2;
      this.stats.duplicated++;
      this.log(from, `x duplicated: ${label}`);
    }
    for (let i = 0; i < copies; i++) {
      this.at(this.latency(), () => {
        if (to.up) deliver();
      });
    }
  }

  // Request and response over the network. Resolves with the reply, or with
  // TIMEOUT. A timeout tells the caller nothing about whether the request
  // was processed. That ambiguity is the whole problem this project is about.
  call(from: SimNode, toId: string, method: string, body: any, timeoutMs: number): Promise<any> {
    const to = this.nodes.get(toId);
    if (!to) throw new Error(`unknown node ${toId}`);
    const g = from.gen;
    return new Promise((resolve) => {
      let done = false;
      const finish = (value: any) => {
        if (done || !from.up || from.gen !== g) return;
        done = true;
        resolve(value);
      };
      this.at(timeoutMs, () => finish(TIMEOUT));
      this.transmit(from.id, to, `${method} to ${toId}`, () => {
        const tg = to.gen;
        to.handle(method, structuredClone(body), from.id).then(
          (reply) => {
            if (!to.up || to.gen !== tg) return; // crashed before replying
            this.transmit(toId, from, `${method} reply to ${from.id}`, () => finish(structuredClone(reply)));
          },
          (err) => this.log(toId, `handler error: ${err?.message ?? err}`),
        );
      });
    });
  }

  crash(node: SimNode): void {
    if (!node.up) return;
    node.up = false;
    node.gen++;
    node.onCrash();
    this.stats.crashes++;
    this.log(node.id, '!!! CRASH');
  }

  restart(node: SimNode): void {
    if (node.up) return;
    node.up = true;
    node.gen++;
    this.log(node.id, '!!! RESTART');
    node.boot();
  }

  // Process events until the virtual clock reaches untilMs. After each event
  // we yield to Node's event loop so promise continuations run in a fixed order.
  async run(untilMs: number): Promise<void> {
    for (;;) {
      const ev = this.queue.peek();
      if (!ev || ev.at > untilMs) break;
      this.queue.pop();
      this.now = ev.at;
      this.stats.events++;
      ev.fn();
      await new Promise<void>((r) => setImmediate(r));
    }
    this.now = untilMs;
  }
}

export function money(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}
