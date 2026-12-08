# WorkerCurve

WorkerCurve is a local drawing and cutting-proof bench. It traces the same vector
drawing on the main thread or in two independent module workers. The queue uses
the active drawing's completed proof to simulate press tickets. All positions
and feed settings are in millimetres. No external service or machine is required.

## Start on Windows

Run from this directory with Node.js 22.13 or newer and npm.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd start
```

Open http://127.0.0.1:4173. Set `WORKERCURVE_PORT` to choose another port.
On other shells, use `npm` in place of `npm.cmd`.

- Start with **Register / crossing strips**. Trace using **Module workers** at
  **Press** grade. Click the crossing on the sheet to pick the upper plate.
  Raise the lower plate or move it, then trace again. A changed drawing needs a
  new proof before it can be cut.
- If a module station loses contact after receiving a plate's coordinates, the
  whole sheet no longer aborts: the missing plate is handed to another idle
  station for exactly one retry. The retry replays the archived initial
  coordinates and the originally planned grade (Draft 4, Press 16 or Loupe 40
  samples per span); plates already traced are not re-proofed. A late reply
  from the lost station is ignored by the board and the ticket, which adopt
  only the successor result. If the official drawing is revised after the
  handoff starts, the recovered proof is stale against the current revision and
  the ticket gate stays closed until the current drawing is traced again.
- With a press-grade proof, choose **Issue cutting ticket**. Drag the machine
  clock or simulate the cut to inspect motion. Download the traveller (machine
  settings and plate order) or a JSON contour file. Cut tickets model work on a
  bench and are not commands for physical equipment.
- Use **Rosette / engraving stock** at **Loupe** grade to compare timings on a
  denser drawing. **Trace both lanes** runs the lanes sequentially and keeps both
  measurements and checks the sampled toolpath for parity. The timing record
  contains page frame gaps, browser long-task
  overlap, station totals, transfer bytes and observed module resources.
- **Drawing files** saves an editable JSON file and opens an existing file. Files
  are processed locally. Use a saved sample as the reference format.

## Verify

```powershell
npm.cmd test
npm.cmd run test:browser
```

The browser command builds production assets, serves them on a free loopback
port, and runs the installed Chromium headlessly. It uses the standard Windows
Chrome or Edge location by default. Set `WORKERCURVE_CHROMIUM` to a different
local executable (on a sandboxed Linux host point it at a wrapper that passes
`--no-sandbox`). The repeatable probe writes real browser and loopback request
evidence to `.local/browser-evidence.json`. It checks split requests, owned
buffers, cancellation, the cutting queue, ticket immutability, and an injected
station loss that exercises the one-shot handoff retry with the initial
coordinates and grade. It defaults to Chromium's 4× renderer CPU throttling to
make long tasks visible across hosts. Set `WORKERCURVE_TEST_CPU_RATE=1` for an
unthrottled run. Timing values vary by host.

`studio/main.js` is the page entry, `studio/session.js` owns the live drawing
operation, and `execution/worker.js` is the module worker entry. The build
emits hash-named page, worker and separately imported kernel assets, with the
file digests and graph in `.build/manifest.json`. `scripts/serve.mjs` serves
those files on loopback. `tests/production.test.mjs` covers path ownership and
release from the normal execution and queue modules.
