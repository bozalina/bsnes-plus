// Worker emulators for the unattended pass: more than one bsnes, each on a debug port of its
// own, so that recordings play side by side.
//
// A worker is this machine's bsnes started with BSNES_API_PORT set, and with
// BSNES_NO_USAGE_CACHE so that it never writes a cached usage file. It is started on a copy of
// the ROM in a folder of its own, so the save memory and whatever else bsnes keeps beside a ROM
// are the worker's and never the first emulator's. A worker opens bsnes's windows like any other.
//
// The server starts the workers and the server ends them, with SIGKILL: bsnes ignores SIGTERM.
//
// index.ts imports this file anew each time a pass starts.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { Api } from "./record.js";

export interface Worker { api: Api; port: number; pid: number | undefined; kill: () => void }

export interface WorkerDeps {
  launch: (bsnesPath: string, port: number, rom: string) => { pid: number | undefined; kill: () => void };
  apiFor: (port: number) => Api;
  sleep: (ms: number) => Promise<void>;
}

/** The debug API of the bsnes on a port. */
export function apiFor(port: number): Api {
  return async (method, path, body) => {
    const init: RequestInit = { method, headers: { "Content-Type": "application/json" } };
    if (body !== undefined) init.body = JSON.stringify(body);
    let res: Response;
    try { res = await fetch(`http://127.0.0.1:${port}${path}`, init); }
    catch { throw new Error(`Cannot reach the worker bsnes on port ${port}.`); }
    const json: any = await res.json();
    if (!res.ok) throw new Error(`bsnes API error ${res.status}: ${json.message ?? json.error ?? res.statusText}`);
    return json;
  };
}

const real: WorkerDeps = {
  launch: (bsnesPath, port, rom) => {
    const child: ChildProcess = spawn(bsnesPath, ["--show-debugger", rom], {
      stdio: "ignore", env: { ...process.env, BSNES_API_PORT: String(port), BSNES_NO_USAGE_CACHE: "1" },
    });
    child.on("error", () => { /* an emulator that never started is found by the wait below */ });
    return { pid: child.pid, kill: () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } } };
  },
  apiFor,
  sleep: ms => new Promise(r => setTimeout(r, ms)),
};

/**
 * Starts `count` workers on ports from `basePort` up, each with its own copy of the ROM under
 * `dir`, and returns them once each has the cartridge loaded. If one does not come up, every
 * worker started is ended and the error says which.
 */
export async function startWorkers(count: number, bsnesPath: string, rom: string, dir: string, basePort: number,
                                   deps: WorkerDeps = real): Promise<Worker[]> {
  const workers: Worker[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const port = basePort + i;
      const home = join(dir, `worker-${i}`);
      mkdirSync(home, { recursive: true });
      const copy = join(home, basename(rom));
      copyFileSync(rom, copy);
      const child = deps.launch(bsnesPath, port, copy);
      workers.push({ api: deps.apiFor(port), port, pid: child.pid, kill: child.kill });
    }
    // started together, then waited for one by one: a bsnes takes a few seconds to open
    for (const worker of workers) {
      let up = false;
      for (let tries = 0; tries < 120 && !up; tries++) {
        try { up = (await worker.api("GET", "/status")).loaded === true; } catch { /* not listening yet */ }
        if (!up) await deps.sleep(500);
      }
      if (!up) throw new Error(`The worker bsnes on port ${worker.port} did not come up with its cartridge within 60 seconds.`);
    }
    return workers;
  } catch (e) {
    for (const worker of workers) worker.kill();
    throw e;
  }
}
