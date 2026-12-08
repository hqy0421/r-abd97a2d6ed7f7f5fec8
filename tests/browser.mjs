import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, mkdtemp, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startServer } from '../scripts/serve.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, '.local');
const candidates = [
  process.env.WORKERCURVE_CHROMIUM,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/chromium',
].filter(Boolean);
let executable;
for (const path of candidates) {
  if (await access(path).then(() => true, () => false)) {
    executable = path;
    break;
  }
}
if (!executable) throw new Error('Set WORKERCURVE_CHROMIUM to a local Chromium executable');
const build = spawnSync(process.execPath, ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) throw new Error('Production build failed');

await mkdir(out, { recursive: true });
const profile = await mkdtemp(join(out, 'browser-'));
const requests = [];
const { server, manifest, url } = await startServer(0, requests);
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: executable,
    headless: true,
    downloadsPath: out,
    acceptDownloads: true,
    viewport: { width: 1480, height: 1000 },
  });
  context.setDefaultTimeout(30000);
  const page = context.pages()[0];
  const cdp = await context.newCDPSession(page);
  const throttle = Number(process.env.WORKERCURVE_TEST_CPU_RATE ?? '4');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  const workerUrls = [];
  const pageErrors = [];
  page.on('worker', worker => workerUrls.push(new URL(worker.url()).pathname));
  page.on('pageerror', error => pageErrors.push(error.message));

  const waitNotice = text => page.waitForFunction(value =>
    document.getElementById('studio-notice').textContent === value, text);
  const trace = async () => {
    await page.locator('#trace-drawing').click();
    await waitNotice('Tracing complete');
  };
  const download = async (label, name) => {
    const pending = page.waitForEvent('download');
    await page.getByRole('button', { name: label, exact: true }).click();
    const file = await pending;
    const path = join(profile, name + '.json');
    await file.saveAs(path);
    return JSON.parse(await readFile(path, 'utf8'));
  };
  const gate = () => page.locator('#issue-ticket').isEnabled();
  const pathsSince = i => requests.slice(i).map(request => request.path);
  const forBefore = () => requests.length;
  const actualEvidence = {};

  await page.goto(url, { waitUntil: 'networkidle' });
  assert.equal(await page.title(), 'WorkerCurve · Tracing bench');
  const shell = pathsSince(0);
  const initialResources = await page.evaluate(() => performance.getEntriesByType('resource')
    .map(entry => ({ path: new URL(entry.name).pathname, bytes: entry.transferSize, duration: entry.duration })));
  assert.ok(shell.includes('/' + manifest.app));
  assert.ok(shell.includes('/' + manifest.style));
  assert.ok(shell.every(path => !/station-|kernel-/.test(path)));
  assert.equal(workerUrls.length, 0);
  assert.deepEqual(pageErrors, []);
  assert.equal(await gate(), false);

  await page.locator('#drawing-sample').selectOption('engraving');
  await page.locator('#grade').selectOption('loupe');
  let offset = forBefore();
  await trace();
  const worker = await download('Save timing record', 'worker');
  const coldWorkerRequests = pathsSince(offset);
  assert.ok(coldWorkerRequests.includes('/' + manifest.worker));
  assert.ok(coldWorkerRequests.some(path => path.includes('worker-kernel-')));
  assert.ok(coldWorkerRequests.every(path => !path.includes('page-kernel-')));
  assert.ok(workerUrls.length >= 2);
  assert.deepEqual(worker.stations.slots.map(slot => slot.slot), [1, 2]);
  assert.equal(worker.stations.workerReplies, 4);
  assert.equal(worker.stations.detachedInputs, 4);
  assert.ok(worker.stations.transferred > 1000000);
  assert.ok(worker.stations.resources.some(row => row.path.includes('worker-kernel-')));
  assert.equal(await gate(), true);

  offset = forBefore();
  await trace();
  const warmWorker = await download('Save timing record', 'warm-worker');
  const warmWorkerRequests = pathsSince(offset);
  assert.ok(warmWorkerRequests.every(path => !/station-|kernel-/.test(path)));
  assert.equal(warmWorker.stations.workerReplies, 4);
  assert.equal(warmWorker.samples, worker.samples);

  await page.locator('#lane').selectOption('main');
  offset = forBefore();
  await trace();
  const main = await download('Save timing record', 'main');
  const coldMainRequests = pathsSince(offset);
  assert.ok(coldMainRequests.some(path => path.includes('page-kernel-')));
  assert.ok(coldMainRequests.every(path => !path.includes('worker-kernel-')));
  assert.equal(main.stations.transferred, 0);
  assert.equal(main.samples, worker.samples);
  for (const record of [main, worker, warmWorker]) {
    assert.equal(record.measurement.longTaskSupported, true);
    assert.ok(record.measurement.frameIntervals.length);
    assert.ok(record.measurement.wallMs > 0);
    assert.ok(record.measurement.longTasks.every(task => task.duration >= 50));
  }

  await page.locator('#lane').selectOption('worker');
  const cancelledInFlight = await page.evaluate(() => {
    const cancel = document.getElementById('cancel-trace');
    const progress = document.querySelector('progress');
    return new Promise(resolve => {
      const watch = new MutationObserver(() => {
        if (progress.hidden || progress.value <= 0 || progress.value >= progress.max || cancel.disabled) return;
        watch.disconnect();
        clearTimeout(timer);
        cancel.click();
        resolve(true);
      });
      const timer = setTimeout(() => {
        watch.disconnect();
        resolve(false);
      }, 10000);
      watch.observe(progress, { attributes: true, attributeFilter: ['value'] });
      document.getElementById('trace-drawing').click();
    });
  });
  assert.equal(cancelledInFlight, true);
  await waitNotice('Stopped at the bench');
  assert.equal(await gate(), false);
  const cancelledRun = await download('Save timing record', 'after-cancel');
  assert.equal(cancelledRun.runId, main.runId);
  actualEvidence.cancel = {
    observedInFlightProgress: true,
    priorLedgerUnchanged: cancelledRun.runId,
    cutGateClosed: true,
  };

  await page.locator('#drawing-sample').selectOption('register');
  await page.locator('#grade').selectOption('press');
  await page.getByRole('button', { name: 'Trace both lanes', exact: true }).click();
  await page.getByText('Both lanes agree on the sampled toolpath', { exact: true }).waitFor();
  const board = page.locator('canvas');
  const box = await board.boundingBox();
  await board.click({ position: { x: box.width / 2, y: box.height / 2 } });
  await page.waitForFunction(() => document.querySelector('[data-plate-id="lake"]').getAttribute('aria-pressed') === 'true');
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 1');
  const firstTicket = await download('Download contours', 'first-ticket');
  assert.deepEqual(firstTicket.cuts.map(cut => cut.stroke), ['horizontal', 'upright']);
  assert.equal(firstTicket.cuts[0].points[0][0], 18);
  await page.getByRole('button', { name: 'Back to drawing', exact: true }).click();
  await page.locator('[data-plate-id="ochre"]').click();
  await page.getByRole('button', { name: '→', exact: true }).click();
  assert.equal(await gate(), false);
  const previous = await download('Download contours', 'unchanged-ticket');
  assert.deepEqual(previous, firstTicket);
  await trace();
  assert.equal(await gate(), true);
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 2');
  const revised = await download('Download contours', 'revised-ticket');
  assert.equal(revised.cuts[0].points[0][0], 20);
  assert.ok(revised.revision > firstTicket.revision);
  actualEvidence.release = {
    oldProofIneligibleAfterEdit: true,
    laneParity: true,
    topPlatePickedAtCrossing: 'lake',
    revisions: [firstTicket.revision, revised.revision],
    plateOrder: revised.cuts.map(cut => cut.plate),
    firstX: [firstTicket.cuts[0].points[0][0], revised.cuts[0].points[0][0]],
  };

  await page.getByRole('button', { name: 'Back to drawing', exact: true }).click();
  await page.locator('[data-plate-id="lake"]').click();
  await page.getByRole('button', { name: 'Hide plate', exact: true }).click();
  await trace();
  assert.equal(await gate(), true);
  await page.locator('#issue-ticket').click();
  const hidden = await download('Download contours', 'one-visible-plate');
  assert.deepEqual(hidden.cuts.map(cut => cut.plate), ['ochre']);
  actualEvidence.release.onlyVisiblePlates = hidden.cuts.map(cut => cut.plate);

  await page.getByRole('button', { name: 'Go to end', exact: true }).click();
  await page.getByRole('button', { name: 'Clear complete ticket', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: /^#3/ }).count(), 0);
  await page.getByRole('button', { name: 'Back to drawing', exact: true }).click();
  await page.locator('[data-plate-id="ochre"]').click();
  const step = page.getByLabel('Nudge step (mm)', { exact: true });
  await step.fill('45');
  await page.getByRole('button', { name: '↑', exact: true }).click();
  await trace();
  assert.equal(await gate(), false);
  assert.match(await page.locator('#cut-gate').textContent(), /crosses the top trim boundary/);
  actualEvidence.release.trimViolationBlocked = true;

  // Recovery e2e with real module workers. Reset to the pristine register
  // sheet at press grade on the worker lane, then arm a one-shot station-loss
  // fault on the ochre plate. The deferred break runs after both plates have
  // been placed on the two stations, matching a station going offline right
  // after it received its coordinates.
  await page.evaluate(() => {
    const session = globalThis.__workercurve.session;
    session.sample('register');
    session.pool.injectOfflineFault(job => job.layerId === 'ochre', { defer: true });
  });
  const beforeRecovery = await page.evaluate(() => ({
    poolSlots: globalThis.__workercurve.session.pool.status().slots.map(slot => ({
      number: slot.number,
      completed: slot.completed,
      started: slot.started,
    })),
  }));
  await page.locator('#trace-drawing').click();
  await page.waitForFunction(
    () => /recovered by one handoff retry/.test(document.getElementById('studio-notice').textContent),
    null,
    { timeout: 30000 },
  );

  const recovery = await page.evaluate(() => {
    const session = globalThis.__workercurve.session;
    const proof = session.proof;
    const row = session.ledger.latest();
    return {
      notice: document.getElementById('studio-notice').textContent,
      handoffLine: document.getElementById('handoff-status').textContent,
      handoffs: session.handoffs.map(record => ({
        layerId: record.job.layerId,
        fromStation: record.fromStation,
        toStation: record.toStation,
        attempt: record.attempt,
        quality: record.quality,
        digest: record.coordinateDigest,
      })),
      plates: proof ? proof.plates.map(plate => plate.layerId) : null,
      traceSlots: proof ? proof.traces.map(trace => trace.slot) : null,
      firstSampleX: proof ? proof.plates[0].samples[0] : null,
      poolSlots: session.pool.status().slots.map(slot => ({
        number: slot.number,
        completed: slot.completed,
        started: slot.started,
      })),
      ledgerSlots: row ? row.stations.slots.map(slot => ({ slot: slot.slot, plates: slot.plates })) : null,
      workerReplies: row ? row.stations.workerReplies : null,
    };
  });
  assert.equal(recovery.handoffs.length, 1, 'exactly one handoff retry');
  assert.deepEqual(recovery.handoffs[0], {
    layerId: 'ochre',
    fromStation: 1,
    toStation: 2,
    attempt: 2,
    quality: 'press',
    digest: recovery.handoffs[0].digest,
  });
  assert.match(recovery.handoffs[0].digest, /^fnv1a-[0-9a-f]{8}$/);
  assert.deepEqual(recovery.plates, ['ochre', 'lake']);
  assert.equal(recovery.firstSampleX, 18, 'successor result keeps the initial ochre coordinate');
  assert.deepEqual(recovery.traceSlots, [2, 2],
    'both adopted traces are credited to the replacement station');
  // The pool is shared by every earlier scenario in this page, so its
  // completion counters are cumulative; compare the recovery run's delta.
  const beforeSlots = Object.fromEntries(beforeRecovery.poolSlots.map(slot => [slot.number, slot]));
  const afterSlots = Object.fromEntries(recovery.poolSlots.map(slot => [slot.number, slot]));
  assert.equal(afterSlots[1].completed - beforeSlots[1].completed, 0,
    'the faulted station never completes the lost ochre attempt');
  assert.equal(afterSlots[1].started, false, 'the faulted station worker is torn down');
  assert.equal(afterSlots[2].completed - beforeSlots[2].completed, 2,
    'the replacement station traces the sibling plate and the ochre retry');
  assert.equal(afterSlots[2].started, true);
  const poolSlotDeltas = recovery.poolSlots.map(slot => ({
    number: slot.number,
    completedDelta: slot.completed - beforeSlots[slot.number].completed,
    startedAfterFault: slot.started,
  }));
  assert.deepEqual(recovery.ledgerSlots, [{ slot: 2, plates: 2 }]);
  assert.equal(recovery.workerReplies, 2);
  assert.equal(
    recovery.handoffLine,
    'Plate ochre: station 1 lost contact — one retry on station 2 using the initial press coordinates',
  );
  assert.match(recovery.notice, /1 plate recovered by one handoff retry/);
  assert.equal(await gate(), true, 'the recovered proof opens the ticket gate');

  // The recovered proof issues the next ticket (#4: #1-#3 were issued above
  // and #3 was cleared). Its contours carry the initial coordinates.
  await page.locator('#issue-ticket').click();
  await waitNotice('Issued cutting ticket 4');
  const recoveryTicket = await download('Download contours', 'recovery-ticket');
  assert.equal(recoveryTicket.ticket, 4);
  assert.equal(recoveryTicket.grade, 'press');
  assert.deepEqual(recoveryTicket.cuts.map(cut => cut.plate), ['ochre', 'lake']);
  assert.equal(recoveryTicket.cuts[0].points[0][0], 18);

  // R6 through the real UI: editing the official artwork after the recovered
  // run invalidates the old proof, so the gate closes and no new ticket can
  // be issued for the old toolpath. Ticket #4 already issued stays byte-equal.
  await page.locator('[data-plate-id="ochre"]').click();
  await page.getByLabel('Nudge step (mm)', { exact: true }).fill('1');
  await page.getByRole('button', { name: '→', exact: true }).click();
  await page.waitForFunction(() => {
    const gateText = document.getElementById('cut-gate').textContent;
    return /Trace the current drawing/.test(gateText) &&
      document.getElementById('issue-ticket').disabled;
  });
  assert.equal(await gate(), false);
  const recoveryTicketAfterEdit = await download('Download contours', 'recovery-ticket-after-edit');
  assert.deepEqual(recoveryTicketAfterEdit, recoveryTicket,
    'the issued recovery ticket is immutable after the artwork revision');

  actualEvidence.recovery = {
    scenario: 'station loss after coordinate receipt; one handoff retry on the other station',
    handoffs: recovery.handoffs,
    handoffLine: recovery.handoffLine,
    proofPlates: recovery.plates,
    firstSampleX: recovery.firstSampleX,
    traceSlots: recovery.traceSlots,
    poolSlotsBefore: beforeRecovery.poolSlots,
    poolSlotsAfter: recovery.poolSlots,
    poolSlotDeltas,
    ledgerSlots: recovery.ledgerSlots,
    workerReplies: recovery.workerReplies,
    ticketNumber: recoveryTicket.ticket,
    ticketPlates: recoveryTicket.cuts.map(cut => cut.plate),
    ticketFirstX: recoveryTicket.cuts[0].points[0][0],
    gateClosedAfterArtworkEdit: true,
    issuedTicketImmutableAfterEdit: true,
  };

  assert.deepEqual(pageErrors, []);
  const result = {
    browser: await page.evaluate(() => navigator.userAgent),
    executable,
    platform: process.platform,
    rendererCpuThrottle: throttle,
    url,
    capturedAt: new Date().toISOString(),
    manifest: { app: manifest.app, worker: manifest.worker, files: manifest.files },
    initial: { requests: shell, resources: initialResources },
    workerUrls,
    coldWorkerRequests,
    warmWorkerRequests,
    coldMainRequests,
    measurement: { worker, warmWorker, main },
    checks: actualEvidence,
    requests,
  };
  const target = process.argv[2] ? resolve(process.argv[2]) : join(out, 'browser-evidence.json');
  await writeFile(target, JSON.stringify(result, null, 2) + '\n');
  console.log('PASS Chromium: split requests, two Worker realms, transfer, cancellation, release, ticket immutability and one-shot station handoff recovery');
  for (const row of [worker, warmWorker, main]) {
    const m = row.measurement;
    console.log(row.mode, m.wallMs.toFixed(1) + ' ms',
      m.frameCount + ' frame gaps', m.longTasks.length + ' long tasks',
      row.stations.transferred + ' bytes');
  }
  console.log(target);
} finally {
  await context?.close();
  await new Promise(resolve => server.close(resolve));
}
