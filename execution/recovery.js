import { findLayer } from '../artwork/document.js';
import { clonePacket, encodePlate, packetDigest } from '../geometry/packet.js';
import { checkSignal } from './plan.js';

// A missing plate may be handed to another idle station exactly once.
export const HANDOFF_RETRY_LIMIT = 1;

/**
 * Build the packet source for one plate run. The first encoded packet is the
 * initial coordinates dispatched to the original station; its buffers are
 * transferred away, so an independent archive of the same bytes is kept for
 * the supervised retry. The retry therefore replays the initial coordinates
 * even if the live drawing was edited afterwards, and the job's frozen
 * `quality` (the planned precision) is never replaced.
 */
export function createPacketSource(layer) {
  const original = encodePlate(layer);
  const archive = clonePacket(original);
  let firstDispatch = true;
  return {
    digest: packetDigest(archive),
    getPacket() {
      if (firstDispatch) {
        firstDispatch = false;
        return original;
      }
      return clonePacket(archive);
    },
  };
}

/**
 * Recognize a station-loss fault reported by StationPool. Pool break-down
 * errors carry the 1-based station number they came from; plain station
 * `failed` replies (for example a trace rejection) are not loss of contact
 * and must not trigger a handoff.
 */
export function stationFaultInfo(error) {
  if (!error) return null;
  const slot = Number.isInteger(error.stationSlot) ? error.stationSlot : null;
  const message = error.message ?? '';
  const offline = error.stationFault === true ||
    /station went offline|unreadable station reply|went offline/i.test(message);
  if (!offline) return null;
  return { slot, reason: message || 'Station went offline' };
}

/**
 * Trace one plan job, allowing a single supervised handoff after the station
 * loses contact. Already delivered plates are never passed here again by the
 * caller, so completed plates are not re-proofed.
 */
export async function runJobWithHandoff(options) {
  const {
    job,
    layer,
    pool,
    signal,
    onProgress,
    onReceipt,
    onHandoff,
    retryLimit = HANDOFF_RETRY_LIMIT,
  } = options;
  const source = createPacketSource(layer);
  let attempt = 1;
  let excludeSlots = [];

  for (;;) {
    checkSignal(signal);
    try {
      const receipt = await pool.submit(
        job,
        source.getPacket,
        signal,
        (done, total) => onProgress?.(job, done, total),
        { attempt, excludeSlots },
      );
      checkSignal(signal);
      // Only the attempt that actually settles is adopted by the assembly.
      onReceipt?.(job, receipt, {
        attempt,
        handedOff: attempt > 1,
        coordinateDigest: source.digest,
      });
      return receipt;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      const fault = stationFaultInfo(error);
      if (attempt > retryLimit || !fault) throw error;
      attempt += 1;
      if (fault.slot != null) excludeSlots = [fault.slot - 1];
      onHandoff?.({
        job,
        attempt,
        fromStation: fault.slot,
        reason: fault.reason,
        quality: job.quality,
        coordinateDigest: source.digest,
      });
      // Let the pool finish releasing the broken slot before re-dispatching.
      await Promise.resolve();
    }
  }
}

/**
 * Run every visible plate of a plan on the worker pool. Plates run concurrently
 * and each independently gets at most one handoff retry; a plate that already
 * succeeded is untouched.
 */
export async function runJobsWithHandoff(options) {
  const {
    document,
    plan,
    pool,
    signal,
    onProgress,
    onReceipt,
    onHandoff,
    retryLimit = HANDOFF_RETRY_LIMIT,
  } = options;
  checkSignal(signal);
  await Promise.all(plan.jobs.map(job => {
    const layer = findLayer(document, job.layerId);
    return runJobWithHandoff({
      job,
      layer,
      pool,
      signal,
      onProgress,
      onReceipt,
      onHandoff,
      retryLimit,
    });
  }));
}
