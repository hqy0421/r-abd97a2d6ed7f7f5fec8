import { inputTransfers } from '../geometry/packet.js';
import { assertReceipt, cancelled, checkSignal } from './plan.js';

export function browserStation() {
  return new Worker(new URL('./worker.js', import.meta.url), {
    type: 'module',
    name: 'plate-tracer',
  });
}

export class StationPool {
  constructor(size = 2, factory = browserStation) {
    if (!Number.isInteger(size) || size < 1 || size > 8) {
      throw new RangeError('Invalid station count');
    }
    this.factory = factory;
    this.waiting = [];
    this.closed = false;
    this.slots = Array.from({ length: size }, (_, index) => ({
      index,
      worker: null,
      active: null,
      completed: 0,
    }));
  }

  status() {
    return {
      queued: this.waiting.map(entry => entry.job.id),
      slots: this.slots.map(slot => ({
        number: slot.index + 1,
        occupied: slot.active?.job.id ?? null,
        completed: slot.completed,
        started: Boolean(slot.worker),
      })),
    };
  }

  submit(job, getPacket, signal, progress, options = {}) {
    checkSignal(signal);
    if (this.closed) throw new Error('Stations are closed');
    return new Promise((resolve, reject) => {
      const entry = {
        job,
        getPacket,
        signal,
        progress,
        resolve,
        reject,
        queuedAt: performance.now(),
        slot: null,
        detached: false,
        attempt: options.attempt ?? 1,
        excludeSlots: new Set(options.excludeSlots ?? []),
      };
      entry.abort = () => {
        if (entry.slot) {
          entry.slot.worker.postMessage({ kind: 'stop', id: job.id });
        } else {
          this.waiting = this.waiting.filter(other => other !== entry);
          this.settle(entry, null, cancelled(signal.reason));
        }
      };
      signal.addEventListener('abort', entry.abort, { once: true });
      this.waiting.push(entry);
      this.dispatch();
    });
  }

  settle(entry, value, error) {
    entry.signal.removeEventListener('abort', entry.abort);
    entry.slot = null;
    if (error) entry.reject(error);
    else entry.resolve(value);
  }

  // Probe/test aid: arm a one-shot simulation of a station losing contact
  // after it received its work message. It runs the same breakSlot path as a
  // real worker error, so the supervised handoff is exercised end to end.
  // With `defer`, the break is scheduled as a microtask so the whole initial
  // dispatch burst (including the sibling plate on the other station) settles
  // first; the retry then queues behind the still-busy sibling station.
  injectOfflineFault(predicate, options = {}) {
    this.faults ??= [];
    const fault = { predicate, fired: false, defer: options.defer === true };
    this.faults.push(fault);
    return () => {
      this.faults = (this.faults ?? []).filter(item => item !== fault);
    };
  }

  connect(slot) {
    const worker = this.factory();
    slot.worker = worker;
    worker.onmessage = event => {
      if (slot.worker === worker) this.receive(slot, event.data);
    };
    worker.onerror = event => {
      event.preventDefault?.();
      if (slot.worker === worker) {
        this.breakSlot(slot, new Error(event.message || 'Station went offline'));
      }
    };
    worker.onmessageerror = () => {
      if (slot.worker === worker) this.breakSlot(slot, new Error('Unreadable station reply'));
    };
  }

  breakSlot(slot, error) {
    slot.worker?.terminate();
    slot.worker = null;
    const entry = slot.active;
    slot.active = null;
    if (entry) {
      if (error instanceof Error) {
        error.stationSlot = slot.index + 1;
        error.stationFault = true;
      }
      this.settle(entry, null, error);
    }
    this.dispatch();
  }

  fireFault(slot, entry) {
    for (const fault of this.faults ?? []) {
      if (!fault.fired && fault.predicate(entry.job, entry.attempt)) {
        fault.fired = true;
        const error = new Error('Station went offline');
        if (!fault.defer) {
          this.breakSlot(slot, error);
          return;
        }
        queueMicrotask(() => {
          if (!this.closed && slot.active === entry) this.breakSlot(slot, error);
        });
        return;
      }
    }
  }

  dispatch() {
    if (this.closed) return;
    // Place queued entries FIFO, but let a supervised handoff skip the station
    // that just went offline via entry.excludeSlots and wait for another idle
    // slot. Each placement restarts the scan so slot state stays consistent.
    let placed = true;
    while (placed) {
      placed = false;
      for (let index = 0; index < this.waiting.length; index++) {
        const entry = this.waiting[index];
        const slot = this.slots.find(candidate =>
          !candidate.active && !entry.excludeSlots.has(candidate.index));
        if (!slot) continue;
        this.waiting.splice(index, 1);
        slot.active = entry;
        entry.slot = slot;
        try {
          if (!slot.worker) this.connect(slot);
          const packet = entry.getPacket();
          const buffers = inputTransfers(packet);
          entry.sentAt = performance.now();
          slot.worker.postMessage(
            { kind: 'work', job: entry.job, attempt: entry.attempt, packet },
            buffers,
          );
          entry.detached = buffers.every(buffer => buffer.byteLength === 0);
          this.fireFault(slot, entry);
        } catch (error) {
          this.breakSlot(slot, error);
        }
        placed = true;
        break;
      }
    }
  }

  receive(slot, message) {
    const entry = slot.active;
    if (!entry || message.id !== entry.job.id) return;
    try {
      assertReceipt(entry.job, message);
    } catch (error) {
      this.breakSlot(slot, error);
      return;
    }
    if (message.kind === 'progress') {
      if (!entry.signal.aborted) entry.progress(message.completed, message.total);
      return;
    }
    slot.active = null;
    if (entry.signal.aborted || message.kind === 'cancelled') {
      this.settle(entry, null, cancelled(entry.signal.reason));
    } else if (message.kind === 'done') {
      slot.completed++;
      this.settle(entry, {
        ...message,
        trace: {
          ...message.trace,
          mode: 'worker',
          slot: slot.index + 1,
          detached: entry.detached,
          queuedAt: entry.queuedAt,
          sentAt: entry.sentAt,
          returnedAt: performance.now(),
        },
      });
    } else {
      this.settle(entry, null, new Error(message.reason || 'Unexpected station reply'));
    }
    this.dispatch();
  }

  close() {
    this.closed = true;
    const error = cancelled('Desk closed');
    for (const entry of this.waiting.splice(0)) this.settle(entry, null, error);
    for (const slot of this.slots) this.breakSlot(slot, error);
  }
}
