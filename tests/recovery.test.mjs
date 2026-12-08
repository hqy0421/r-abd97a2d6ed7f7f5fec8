import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DrawingDesk } from '../artwork/editor.js';
import { registerSheet } from '../artwork/samples.js';
import { planRun } from '../execution/plan.js';
import { executePlan } from '../execution/runner.js';
import { StationPool } from '../execution/pool.js';
import { stationFaultInfo } from '../execution/recovery.js';
import { encodePlate, packetDigest } from '../geometry/packet.js';
import { tracePlate } from '../geometry/kernel.js';
import { ProofAssembly } from '../proof/assembly.js';
import { releaseDecision } from '../press/program.js';
import { CutQueue } from '../press/transport.js';
import { MACHINES } from '../press/machine.js';
import { contourFile } from '../press/traveller.js';
import { StudioSession } from '../studio/session.js';

// StudioSession's clock uses requestAnimationFrame and reads
// document.visibilityState; the execution/recovery wiring is DOM-free.
globalThis.requestAnimationFrame ??= callback =>
  setTimeout(() => callback(performance.now()), 0);
globalThis.cancelAnimationFrame ??= id => clearTimeout(id);
globalThis.document ??= { visibilityState: 'visible' };

const tick = () => new Promise(resolve => setImmediate(resolve));

class FakeStation {
  constructor() {
    this.messages = [];
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    this.terminated = false;
  }

  postMessage(message, transfers = []) {
    this.messages.push(structuredClone(message, { transfer: transfers }));
  }

  deliver(message) {
    this.onmessage?.({ data: message });
  }

  goOffline(message = 'Station went offline') {
    this.onerror?.({ message, preventDefault() {} });
  }

  terminate() {
    this.terminated = true;
  }
}

function registerRun(serial = 11) {
  const desk = new DrawingDesk(registerSheet());
  const document = desk.document;
  const plan = planRun(document, desk.revision, 'press', serial);
  return { desk, document, plan };
}

function traceReceipt(job, desk) {
  const layer = desk.document.layers[job.order];
  return {
    kind: 'done',
    id: job.id,
    runId: job.runId,
    layerId: job.layerId,
    result: tracePlate(encodePlate(layer), job.quality),
    trace: { cold: false, resources: [] },
  };
}

// A station traces the packet it was actually handed, not the live document.
function doneForPacket(job, packet) {
  return {
    kind: 'done',
    id: job.id,
    runId: job.runId,
    layerId: job.layerId,
    result: tracePlate(packet, job.quality),
    trace: { cold: false, resources: [] },
  };
}

function harness(factorySize = 2) {
  const stations = [];
  const pool = new StationPool(factorySize, () => {
    const station = new FakeStation();
    stations.push(station);
    return station;
  });
  const handoffs = [];
  let assembly = null;
  return {
    stations,
    pool,
    handoffs,
    get assembly() {
      return assembly;
    },
    async run({ document, plan, signal = new AbortController().signal } = {}) {
      assembly = new ProofAssembly(plan);
      return executePlan({
        document,
        plan,
        pool,
        mode: 'worker',
        signal,
        onProgress() {},
        onHandoff: event => handoffs.push(event),
        onReceipt(job, receipt) {
          assembly.accept(job, receipt);
        },
      });
    },
  };
}

test('lost station plate is retried once on another idle station with initial coordinates and grade', async () => {
  const { desk, document, plan } = registerRun();
  const rig = harness();
  const runPromise = rig.run({ document, plan });

  // Both plates are dispatched to the two stations synchronously.
  assert.equal(rig.stations.length, 2);
  const [lost, healthy] = rig.stations;
  assert.equal(lost.messages[0].job.layerId, 'ochre');
  assert.equal(healthy.messages[0].job.layerId, 'lake');
  const initialOchrePacket = lost.messages[0].packet;

  // Station 1 receives the ochre coordinates, then loses contact.
  lost.goOffline();

  // The other plate (lake) finishes on the healthy station first.
  healthy.deliver(traceReceipt(plan.jobs[1], desk));
  await tick();

  // The missing ochre plate is re-dispatched exactly once, to the other slot.
  assert.equal(healthy.messages.length, 2);
  const retryWork = healthy.messages[1];
  assert.equal(retryWork.kind, 'work');
  assert.equal(retryWork.job.layerId, 'ochre');
  assert.equal(retryWork.job.quality, 'press', 'retry must keep the planned precision');
  assert.deepEqual(
    Array.from(retryWork.packet.coords),
    Array.from(initialOchrePacket.coords),
    'retry must replay the initial coordinates',
  );
  assert.deepEqual(
    Array.from(retryWork.packet.stops),
    Array.from(initialOchrePacket.stops),
  );
  assert.equal(packetDigest(retryWork.packet), rig.handoffs[0].coordinateDigest);
  assert.equal(lost.messages.length, 1, 'the lost station never receives a retry');
  assert.equal(
    healthy.messages.filter(message => message.job.layerId === 'lake').length,
    1,
    'completed plate is not re-proofed',
  );

  // The replacement station delivers the adopted result.
  const successor = traceReceipt(plan.jobs[0], desk);
  healthy.deliver({ kind: 'done', ...successor });

  // The lost station replies late with a complete but different toolpath.
  const late = traceReceipt(plan.jobs[0], desk);
  late.result.samples[0] += 999;
  lost.deliver({ kind: 'done', ...late });

  await runPromise;
  const proof = rig.assembly.finish();

  assert.deepEqual(proof.plates.map(plate => plate.layerId), ['ochre', 'lake']);
  assert.equal(proof.plates[0], successor.result, 'board/proof adopt the successor result');
  assert.notEqual(proof.plates[0], late.result);
  assert.equal(proof.plates[0].samples[0], 18, 'initial ochre start coordinate survives');
  assert.deepEqual(proof.traces.map(trace => trace.slot), [2, 2],
    'both adopted traces are credited to the replacement station');

  assert.equal(rig.handoffs.length, 1);
  assert.equal(rig.handoffs[0].job.id, plan.jobs[0].id);
  assert.equal(rig.handoffs[0].fromStation, 1);
  assert.equal(rig.handoffs[0].attempt, 2);
  assert.equal(rig.handoffs[0].quality, 'press');

  assert.deepEqual(
    rig.pool.status().slots.map(slot => [slot.number, slot.completed, slot.started]),
    [[1, 0, false], [2, 2, true]],
  );
  assert.equal(lost.terminated, true);
  rig.pool.close();

  // The recovered proof opens the ticket gate and its contour carries the
  // original coordinates through to the ticket.
  const gate = releaseDecision(proof, desk, 'press');
  assert.equal(gate.ok, true, gate.reason);
  const queue = new CutQueue();
  const ticket = queue.issue(proof, desk, 'press', MACHINES.paper);
  const file = contourFile(ticket);
  assert.deepEqual(file.cuts.map(cut => cut.stroke), ['horizontal', 'upright']);
  assert.equal(file.cuts[0].points[0][0], 18);
  rig.pool.close();
});

test('artwork changed after the handoff started blocks a ticket for the old toolpath', async () => {
  const { desk, document, plan } = registerRun(22);
  const rig = harness();
  const runPromise = rig.run({ document, plan });
  const [lost, healthy] = rig.stations;

  lost.goOffline();
  healthy.deliver(traceReceipt(plan.jobs[1], desk));
  await tick();
  const retryWork = healthy.messages[1];
  assert.equal(retryWork.job.layerId, 'ochre');

  // The official artwork is revised while the successor retry is in flight.
  desk.move(0, 45);
  assert.equal(desk.revision, plan.revision + 1);
  assert.equal(desk.document.layers[0].strokes[0].knots[0].y, 95);

  // The retry still used the initial coordinates and planned grade.
  assert.equal(retryWork.packet.coords[1], 50);
  assert.equal(retryWork.job.quality, 'press');

  // Complete toolpaths arrive from the successor (traced from the retry
  // packet carrying the initial coordinates) and from the late lost station.
  healthy.deliver(doneForPacket(plan.jobs[0], retryWork.packet));
  lost.deliver(doneForPacket(plan.jobs[0], lost.messages[0].packet));

  await runPromise;
  const oldProof = rig.assembly.finish();
  assert.equal(oldProof.revision, plan.revision);
  assert.equal(oldProof.plates[0].samples[1], 50,
    'old-revision proof keeps the initial y coordinate');

  const gate = releaseDecision(oldProof, desk, 'press');
  assert.equal(gate.ok, false);
  assert.match(gate.reason, /Trace the current drawing/);

  const queue = new CutQueue();
  assert.throws(
    () => queue.issue(oldProof, desk, 'press', MACHINES.paper),
    /Trace the current drawing/,
  );
  assert.equal(queue.entries.length, 0, 'no ticket is issued for the changed artwork');
  rig.pool.close();
});

test('a second station failure exhausts the single retry and fails the run', async () => {
  const { desk, document, plan } = registerRun(33);
  const rig = harness();
  const runPromise = rig.run({ document, plan });
  const [lost, healthy] = rig.stations;

  lost.goOffline();
  healthy.deliver(traceReceipt(plan.jobs[1], desk));
  await tick();
  assert.equal(healthy.messages[1].job.layerId, 'ochre');

  // The replacement station also loses contact while running the retry.
  healthy.goOffline('Station went offline');

  await assert.rejects(runPromise, /Station went offline/);
  assert.equal(rig.handoffs.length, 1, 'only one handoff retry is allowed');
  assert.equal(lost.messages.filter(m => m.job.layerId === 'ochre').length, 1);
  assert.equal(healthy.messages.filter(m => m.job.layerId === 'ochre').length, 1);
  assert.equal(rig.assembly.plates.size, 1, 'only the earlier completed plate is accepted');
  rig.pool.close();
});

test('a station trace failure reply is not a loss of contact and is not retried', async () => {
  const { document, plan } = registerRun(44);
  const rig = harness();
  const runPromise = rig.run({ document, plan });
  const [station] = rig.stations;

  station.deliver({
    kind: 'failed',
    id: plan.jobs[0].id,
    runId: plan.runId,
    layerId: plan.jobs[0].layerId,
    reason: 'kernel rejected the path',
  });

  await assert.rejects(runPromise, /kernel rejected the path/);
  assert.equal(rig.handoffs.length, 0);
  assert.equal(station.messages.length, 1, 'no retry dispatch after a plain failure');
  assert.equal(stationFaultInfo(new Error('boom')), null);
  const annotated = new Error('offline');
  annotated.stationSlot = 2;
  annotated.stationFault = true;
  assert.equal(stationFaultInfo(annotated).slot, 2);
  rig.pool.close();
});

test('abort before the handoff re-dispatch cancels the recovery', async () => {
  const { document, plan } = registerRun(55);
  const rig = harness();
  const controller = new AbortController();
  const runPromise = rig.run({ document, plan, signal: controller.signal });
  const rejected = assert.rejects(runPromise, { name: 'AbortError' });
  const [lost, healthy] = rig.stations;

  lost.goOffline();
  controller.abort('Stopped at the bench');
  await tick();

  await rejected;
  const workMessages = healthy.messages.filter(message => message.kind === 'work');
  assert.equal(workMessages.length, 1, 'retry is not dispatched after abort');
  assert.equal(workMessages[0].job.layerId, 'lake');
  assert.equal(lost.messages.length, 1);
  rig.pool.close();
});

test('StudioSession runs the recovery, issues the successor ticket and closes the gate after an edit', async () => {
  const session = new StudioSession();
  try {
    session.sample('register');
    session.quality = 'press';
    session.mode = 'worker';

    const stations = [];
    const pool = new StationPool(2, () => {
      const station = new FakeStation();
      stations.push(station);
      return station;
    });
    session.pool = pool;

    const runPromise = session.run('worker');
    const [lost, healthy] = stations;
    const state = session.active;
    assert.equal(lost.messages[0].job.layerId, 'ochre');
    assert.equal(healthy.messages[0].job.layerId, 'lake');

    lost.goOffline();
    healthy.deliver(traceReceipt(state.plan.jobs[1], session.desk));
    await tick();
    assert.equal(healthy.messages[1].job.layerId, 'ochre');

    const successor = traceReceipt(state.plan.jobs[0], session.desk);
    healthy.deliver(successor);
    const late = traceReceipt(state.plan.jobs[0], session.desk);
    lost.deliver(late);

    const proof = await runPromise;
    assert.equal(session.proof, proof);
    assert.equal(session.proof.plates[0], successor.result, 'session board proof adopts successor');
    assert.equal(session.handoffs.length, 1);
    assert.equal(session.handoffs[0].fromStation, 1);
    assert.equal(session.handoffs[0].toStation, 2);
    assert.match(session.lastMessage, /recovered by one handoff retry/);

    const row = session.ledger.latest();
    assert.equal(row.stations.workerReplies, 2);
    assert.deepEqual(row.stations.slots.map(slot => slot.slot), [2]);

    assert.equal(session.decision().ok, true);
    const ticket = session.release();
    assert.equal(ticket.number, 1);
    assert.equal(ticket.program.runId, proof.runId);
    const file = contourFile(ticket);
    assert.deepEqual(file.cuts.map(cut => cut.plate), ['ochre', 'lake']);
    assert.equal(file.cuts[0].points[0][0], 18);

    // Editing the official drawing after the recovered run invalidates the old
    // proof: the gate closes and no new ticket can be issued for the old art.
    session.desk.move(2, 0);
    assert.equal(session.proof, null);
    assert.equal(session.decision().ok, false);
    assert.match(session.decision().reason, /Trace the current drawing/);
    assert.throws(() => session.release(), /Trace the current drawing/);
    assert.equal(session.queue.entries.length, 1, 'the already issued ticket stays put');
    assert.equal(contourFile(session.queue.active()).cuts[0].points[0][0], 18);
  } finally {
    session.dispose();
  }
});
