// Tests for src/workers.ts: starting worker emulators for the unattended pass.
//
//   node_modules/.bin/tsx --test test/*.test.ts
//
// Nothing here starts bsnes: launching and the debug API are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkers, type WorkerDeps } from "../src/workers.js";

function setup(loadsAfter: (port: number) => number) {
  const dir = mkdtempSync(join(tmpdir(), "workers-"));
  const rom = join(dir, "som.sfc");
  writeFileSync(rom, "the rom");
  const launched: { port: number; rom: string }[] = [];
  const killed: number[] = [];
  const asked = new Map<number, number>();
  const deps: WorkerDeps = {
    launch: (_path, port, copy) => { launched.push({ port, rom: copy }); return { pid: 1000 + port, kill: () => { killed.push(port); } }; },
    apiFor: port => async (_method, path) => {
      assert.equal(path, "/status");
      const n = (asked.get(port) ?? 0) + 1;
      asked.set(port, n);
      if (n < loadsAfter(port)) throw new Error("not listening yet");
      return { paused: false, loaded: true };
    },
    sleep: async () => {},
  };
  return { dir, rom, launched, killed, deps };
}

test("each worker gets a port and a copy of the ROM in a folder of its own", async () => {
  const { dir, rom, launched, killed, deps } = setup(() => 3);
  const workers = await startWorkers(3, "bsnes", rom, join(dir, "w"), 5750, deps);
  assert.deepEqual(workers.map(w => w.port), [5750, 5751, 5752]);
  assert.deepEqual(launched.map(l => l.rom), [0, 1, 2].map(i => join(dir, "w", `worker-${i}`, "som.sfc")));
  for (const l of launched) assert.equal(readFileSync(l.rom, "utf8"), "the rom");
  assert.deepEqual(killed, []);
  workers[1].kill();
  assert.deepEqual(killed, [5751]);
});

test("when a worker does not come up, every worker started is ended", async () => {
  const { dir, rom, killed, deps } = setup(port => (port === 5751 ? Infinity : 1));
  await assert.rejects(startWorkers(3, "bsnes", rom, join(dir, "w"), 5750, deps), /port 5751 did not come up/);
  assert.deepEqual(killed.sort(), [5750, 5751, 5752]);
});
