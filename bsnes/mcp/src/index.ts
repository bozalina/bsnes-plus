import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { spawn } from "child_process";
import { existsSync, readFileSync } from "fs";
import { StepLog, Recorder, playPorts } from "./steplog.js";
import type { Pass } from "./record.js";
import { ALLOW_VARIABLE, refuseChange } from "./guard.js";
import { gateOf } from "./gate.js";

// What a tool that puts values in the machine says of itself (see guard.ts).
const REFUSED_UNLESS_ALLOWED =
  `Refused unless the server's environment has ${ALLOW_VARIABLE}=1: the walk only observes.`;

const BASE_URL = process.env.BSNES_API_URL ?? "http://127.0.0.1:5744";

async function api(
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  body?: unknown
): Promise<unknown> {
  const url = `${BASE_URL}${path}`;
  const init: RequestInit = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (e) {
    throw new Error(
      `Cannot reach bsnes at ${BASE_URL}. ` +
      "Ensure bsnes-plus is running with the debugger window open."
    );
  }

  const json = await res.json();
  if (!res.ok) {
    const msg = (json as any).message ?? (json as any).error ?? res.statusText;
    throw new Error(`bsnes API error ${res.status}: ${msg}`);
  }
  return json;
}

const server = new McpServer({
  name: "bsnes-mcp",
  version: "1.0.0",
});

// Every answer that says where a CPU is goes to the step log: this run's own file in
// BSNES_STEP_LOG_DIR, or else the one file BSNES_STEP_LOG names (see steplog.ts). With neither set
// nothing is logged.
const stepLog = process.env.BSNES_STEP_LOG_DIR
  ? StepLog.inDirectory(process.env.BSNES_STEP_LOG_DIR)
  : new StepLog(process.env.BSNES_STEP_LOG);
// BSNES_STEP_GATE names a command that says when there is too much stepped to step on (gate.ts).
const recorder = new Recorder(api, stepLog, gateOf());
const shown = (answer: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(answer, null, 2) }] });

async function isBsnesRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE_URL}/status`,
      { signal: AbortSignal.timeout(1000) });
    return res.status !== 0;
  } catch {
    return false;
  }
}

server.tool(
  "start_bsnes",
  "Launch bsnes-plus if it is not already running. " +
  "Waits up to 15 seconds for the debug server to become reachable. " +
  "Requires the BSNES_PATH environment variable to be set to the path " +
  "of the bsnes-plus executable. Launches with --show-debugger so the " +
  "debugger window is visible immediately.",
  {},
  async () => {
    if (await isBsnesRunning())
      return { content: [{ type: "text",
        text: "bsnes-plus is already running." }] };

    const bsnesPath = process.env.BSNES_PATH;
    if (!bsnesPath)
      throw new Error(
        "BSNES_PATH environment variable is not set. " +
        "Set it to the path of the bsnes-plus executable."
      );

    spawn(bsnesPath, ["--show-debugger"], { detached: true, stdio: "ignore" })
      .unref();

    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 500));
      if (await isBsnesRunning())
        return { content: [{ type: "text",
          text: "bsnes-plus launched and debug server is reachable." }] };
    }

    throw new Error(
      "bsnes-plus was launched but the debug server did not become " +
      "reachable within 15 seconds. Check that the executable path is " +
      "correct and that this is a debugger build."
    );
  }
);

// Status and execution control

server.tool(
  "bsnes_get_status",
  "Get current emulator state: whether it is paused or running, what caused " +
  "the last break, and CPU registers if paused. Safe to call at any time.",
  {},
  async () => {
    const answer = await api("GET", "/status");
    recorder.logStatus("bsnes_get_status", answer);
    return shown(answer);
  }
);

server.tool(
  "bsnes_break",
  "Pause the emulator immediately. Returns CPU registers, the current " +
  "instruction, and what triggered the break. Use before reading registers " +
  "or memory. At a labeled entry, the response also carries a `comment`: the " +
  "loaded symbol file's first-line comment for the function (mirror-canonicalised, so it fires at the " +
  "$00-$3F/$80-$BF gameplay mirrors too) -- a live drift-check against actual " +
  "behaviour.",
  {},
  async () => {
    const answer = await api("POST", "/break");
    recorder.logBreak("bsnes_break", answer);
    return shown(answer);
  }
);

server.tool(
  "bsnes_resume",
  "Resume execution until the next breakpoint or step boundary. Returns " +
  "immediately — use bsnes_get_status to poll for the next pause. If someone " +
  "frame-stepped the emulator from the UI since the last pause, the first resume " +
  "can stop again at the next frame boundary (breakEvent None, no breakpoint " +
  "consumed): compare the PC against bsnes_list_breakpoints and resume again " +
  "before treating the pause as a hit. Resuming a movie that stopped at a " +
  "breakpoint keeps feeding its recorded input; when the movie runs out the " +
  "emulator pauses at the end of that frame (breakEvent None), so a pause with no " +
  "breakpoint hit after a movie resume can mean the movie ended.",
  {},
  async () => {
    recorder.noteRunning();
    return shown(await api("POST", "/resume"));
  }
);

server.tool(
  "bsnes_run",
  "Exit debug mode and run the emulator at full speed with no breakpoints " +
  "active. Use when analysis is complete.",
  {},
  async () => {
    recorder.noteRunning();
    return shown(await api("POST", "/run"));
  }
);

// Stepping

server.tool(
  "bsnes_step_into",
  "Execute exactly one 65C816 instruction and return the resulting CPU state. " +
  "Enters subroutines (JSR/JSL). Blocks until the step completes. The answer's `access` is what the " +
  "instruction read and wrote, a byte at a time, as bsnes recorded the accesses; `smpAccess` the same for " +
  "the SPC700's last instruction. When stepping " +
  "into a JSR/JSL lands the PC on a labeled entry, the response also carries a " +
  "`comment` (the loaded symbol file's first-line comment for the function) -- a live drift-check on the " +
  "callee's contract.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_into", "step", "cpu", "/step/into"))
);

server.tool(
  "bsnes_step_over",
  "Execute one instruction, stepping over subroutine calls (JSR/JSL) without " +
  "entering them. Blocks until the step completes. If the resulting PC is a " +
  "labeled entry, the response also carries a `comment` (the loaded symbol " +
  "file's first-line comment for the function) -- a live drift-check.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_over", "step_over", "cpu", "/step/over"))
);

server.tool(
  "bsnes_step_out",
  "Run until the current subroutine returns (RTS/RTL/RTI) and return the " +
  "resulting CPU state. Blocks until complete. If the return lands on a labeled " +
  "entry, the response also carries a `comment` (the loaded symbol file's " +
  "first-line comment for the function) -- a live drift-check.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_out", "step_out", "cpu", "/step/out"))
);

server.tool(
  "bsnes_step_run",
  "Single-step a run of instructions in one call and return one line for each: the instruction as " +
  "bsnes disassembles it (with the registers before it executed), a '; name' where the address has a " +
  "comment in the loaded symbols, '-> ADDR' for where execution went, and after it '| r ADDR=VV w ADDR=VV' " +
  "for each byte the instruction read and wrote, in order, as bsnes recorded the accesses. Before each instruction the " +
  "run stops if that instruction is a return (RTS/RTL/RTI; RET/RETI), is a call (JSR/JSL; " +
  "CALL/PCALL/TCALL) unless over_calls is set, or lies outside lo..hi when a range is given; it also " +
  "stops after `count` instructions, and when a step ends with anything but its own step event (a " +
  "read or write breakpoint, say). The answer's last lines say why it stopped and show the " +
  "instruction it stopped on, which has NOT executed: step into a call with bsnes_step_into, over it " +
  "with bsnes_step_over, and through a return with bsnes_step_into. A run started on a call or a " +
  "return therefore executes nothing. Each instruction the run executes is logged as a single step, " +
  "exactly as bsnes_step_into logs it; with over_calls a call is logged as a step over. Requires the " +
  "emulator to be paused. cpu='smp' steps the SPC700 while the S-CPU runs freely.",
  {
    count: z.number().int().min(1).max(500).default(64)
      .describe("The most instructions to execute (default 64, max 500)"),
    cpu: z.enum(["cpu", "smp"]).default("cpu")
      .describe("Which processor to step: cpu = the S-CPU (default), smp = the SPC700"),
    lo: z.string().optional()
      .describe("First address of the range to stay inside, in hex, e.g. 'C08000' (or a 16-bit SPC700 address). S-CPU addresses are compared after mirrors are resolved, so 'C08000' also covers $00:8000"),
    hi: z.string().optional()
      .describe("Last address of the range, in hex, inclusive"),
    over_calls: z.boolean().default(false)
      .describe("Step over calls and go on, instead of stopping before one (default false)"),
  },
  async ({ count, cpu, lo, hi, over_calls }) => {
    const run = await recorder.stepRun("bsnes_step_run", { cpu, count, lo, hi, over_calls });
    const text = [...run.lines, `stopped: ${run.stopped} after ${run.steps} instruction${run.steps === 1 ? "" : "s"}`,
                  `next: ${run.next}`].join("\n");
    return { content: [{ type: "text" as const, text }] };
  }
);

server.tool(
  "bsnes_step_to_vblank",
  "Run until the start of the next VBlank period and return CPU state. " +
  "Useful for analysing frame-boundary code. Blocks up to 30 seconds.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_to_vblank", "run_to", "cpu", "/step/vblank", { until: "vblank" }))
);

server.tool(
  "bsnes_step_to_hblank",
  "Run until the start of the next HBlank period and return CPU state. " +
  "Blocks up to 30 seconds.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_to_hblank", "run_to", "cpu", "/step/hblank", { until: "hblank" }))
);

server.tool(
  "bsnes_step_to_nmi",
  "Run until the next NMI interrupt fires and return CPU state. " +
  "Blocks up to 30 seconds.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_to_nmi", "run_to", "cpu", "/step/nmi", { until: "nmi" }))
);

server.tool(
  "bsnes_step_to_irq",
  "Run until the next IRQ interrupt fires and return CPU state. " +
  "Blocks up to 30 seconds.",
  {},
  async () => shown(await recorder.stepped("bsnes_step_to_irq", "run_to", "cpu", "/step/irq", { until: "irq" }))
);

// System control

server.tool(
  "bsnes_reset",
  "Send a soft reset to the SNES. The emulator continues running after " +
  "reset — call bsnes_break afterward to pause at the reset vector. " +
  "Requires a loaded cartridge with power on.",
  {},
  async () => {
    const answer = await api("POST", "/reset");
    recorder.logRestart("bsnes_reset", "reset");
    return shown(answer);
  }
);

server.tool(
  "bsnes_reload",
  "Reload the currently loaded ROM from disk, resetting all emulator state. " +
  "Useful after the ROM file has been modified externally (e.g. after a new " +
  "assembly build).",
  {},
  async () => {
    const answer = await api("POST", "/reload");
    recorder.logRestart("bsnes_reload", "reload");
    return shown(answer);
  }
);

server.tool(
  "bsnes_power_cycle",
  "Hard reset the SNES (power off then power on). Clears all CPU and PPU " +
  "state. More thorough than bsnes_reset.",
  {},
  async () => {
    const answer = await api("POST", "/power-cycle");
    recorder.logRestart("bsnes_power_cycle", "power_cycle");
    return shown(answer);
  }
);

server.tool(
  "bsnes_load_cartridge",
  "Load a ROM file by absolute filesystem path. Unloads any currently loaded " +
  "game first (saving SRAM). Applies BPS/UPS/IPS patches automatically if " +
  "present alongside the ROM file.",
  {
    path: z.string()
      .describe("Absolute filesystem path to the ROM file, e.g. '/home/user/roms/som.sfc'"),
  },
  async ({ path }) => {
    const answer = await api("POST", "/cartridge/load", { path });
    recorder.logRestart("bsnes_load_cartridge", "cartridge_load", { path });
    return shown(answer);
  }
);

server.tool(
  "bsnes_load_state",
  "Load a bsnes-plus quick-save state by slot number. Slot N loads the " +
  "'<rom>-N.bst' save file from the configured state directory (slot 1 = " +
  "'som-1.bst'). Restores the full machine snapshot — CPU/PPU/APU registers " +
  "and WRAM/VRAM/CGRAM/OAM — so you resume exactly where the state was saved. " +
  "Requires a loaded cartridge with power on (power-cycle or reach any live " +
  "screen first). Fails with 422 if the slot's .bst file does not exist. " + REFUSED_UNLESS_ALLOWED,
  {
    slot: z.number().int().min(1)
      .describe("Quick-save slot number, matching the '-N.bst' filename suffix (slot 1 = <rom>-1.bst)."),
  },
  async ({ slot }) => {
    refuseChange("bsnes_load_state");
    recorder.forgetMovie();
    const answer = await api("POST", "/state/load", { slot });
    await recorder.logChange("bsnes_load_state", { slot });
    return shown(answer);
  }
);

server.tool(
  "bsnes_load_state_file",
  "Load a bsnes-plus save state (.bst) from an arbitrary filesystem path — " +
  "any file, not restricted to the numbered quick-save slots. Restores the " +
  "full machine snapshot: CPU/PPU/APU registers and WRAM/VRAM/CGRAM/OAM. " +
  "Requires a loaded cartridge with power on. Fails with 422 if the path does " +
  "not exist or is not a valid save state for the loaded cartridge. For the " +
  "numbered quick-save slots (<rom>-N.bst), use bsnes_load_state instead. " + REFUSED_UNLESS_ALLOWED,
  {
    path: z.string()
      .describe("Absolute filesystem path to a .bst save-state file, e.g. '/home/user/som-ending.bst'"),
  },
  async ({ path }) => {
    refuseChange("bsnes_load_state_file");
    recorder.forgetMovie();
    const answer = await api("POST", "/state/load-file", { path });
    await recorder.logChange("bsnes_load_state_file", { path });
    return shown(answer);
  }
);

server.tool(
  "bsnes_play_movie",
  "Replay a recorded bsnes movie (.bsv) to reach a known game state. Loads the " +
  "save state embedded at the start of the recording (snapping the machine to where " +
  "you began recording), then plays your recorded controller input at real time — " +
  "exactly like Tools > Movies > Play Movie in the UI — until the movie ends, leaving " +
  "the emulator paused at the movie's end so you can inspect or debug from there. The " +
  ".bsv must have been recorded on the currently loaded cartridge (matched by CRC32). " +
  "If a breakpoint fires during playback, playback stops and the emulator is left " +
  "paused at the breakpoint (stopped='breakpoint' with the break details: " +
  "breakpointHit, opcodeAddr, disasm, cpu); the movie stays armed, so bsnes_resume " +
  "continues it to the next breakpoint or to its end, where the emulator pauses " +
  "again. Because it plays in real time, the call " +
  "blocks for roughly the movie's length, and bsnes gives a blocking call up after ten " +
  "minutes. With wait=false the call returns at once and the movie plays on: " +
  "bsnes_movie_status says how far it is, and it ends paused as always. Requires a " +
  "loaded cartridge with power on that supports save states. A movie holds only the " +
  "answers to the game's controller reads, in order, and nothing about the devices, so " +
  "it plays as recorded only on the controller ports it was recorded with, and a movie " +
  "with its ports is one run: on other ports it is another run, which reaches other " +
  "code. This tool connects the run's devices before it plays: `ports` when given, else " +
  "the ports the manifest named by BSNES_MOVIE_MANIFEST has for the movie, else a joypad " +
  "alone ('joypad+none'): never the ports the emulator was left with. The answer says " +
  "which ports it played on, and the step log records them. The ports stay as set " +
  "afterwards.",
  {
    path: z.string()
      .describe("Absolute filesystem path to a .bsv movie recorded on the loaded cartridge, e.g. '/home/user/som-20260804-101500.bsv'"),
    wait: z.boolean().default(true)
      .describe("Block until the movie ends or a breakpoint fires (default). false: start it and return"),
    ports: z.string().regex(/^[a-z]+\+[a-z]+$/).optional()
      .describe("The run's controller ports as 'port1+port2' by device name, e.g. 'joypad+none' or 'joypad+multitap': the setup an index of runs names. Omitted: the manifest's ports for the movie, or 'joypad+none' when it has none"),
  },
  async ({ path, wait, ports }) => {
    recorder.forgetMovie();
    const named = process.env.BSNES_MOVIE_MANIFEST;
    const manifest = named && existsSync(named) ? readFileSync(named, "utf8") : null;
    await api("PUT", "/ports", playPorts(ports, manifest, path));
    const answer = await api("POST", "/movie/play", wait ? { path } : { path, wait: false });
    recorder.logMovie("bsnes_play_movie", answer);
    return shown(answer);
  }
);

server.tool(
  "bsnes_movie_status",
  "Where the movie started last is: playing or not, the frames it has played, whether the " +
  "emulator is paused, and the controller ports bsnes is set to. A movie that is playing " +
  "while the emulator is paused was stopped by a breakpoint or a break; one that is not " +
  "playing has ended or was never started. Safe to call at any time; logs nothing.",
  {},
  async () => shown(await api("GET", "/movie"))
);

// Usage maps

server.tool(
  "bsnes_usage_clear",
  "Clear the usage maps of the S-CPU and the SPC700, so that what is saved next holds only " +
  "what ran since. The file bsnes caches beside the ROM loses nothing: bsnes keeps what the " +
  "maps held and writes it with what they gain. sticky=true keeps an address's executed bit " +
  "through a later write to it (bsnes clears it on a write otherwise), so RAM code that is " +
  "written over still shows; it stays on until it is set off. arms=true records which way " +
  "every conditional branch goes from here on, in an arm map for each CPU that is cleared " +
  "with the usage maps: bit 0 on a branch's address when it was taken, bit 1 when it was " +
  "not; it stays on until it is set off too.",
  {
    sticky: z.boolean().optional()
      .describe("Set whether a write leaves the executed bit alone. Omitted: unchanged"),
    arms: z.boolean().optional()
      .describe("Set whether the CPUs record each conditional branch's arms. Omitted: unchanged"),
  },
  async ({ sticky, arms }) => shown(await api("POST", "/usage/clear", { ...(sticky === undefined ? {} : { sticky }),
                                                                          ...(arms === undefined ? {} : { arms }) }))
);

server.tool(
  "bsnes_usage_save",
  "Write the usage maps to a file on the bsnes host, as bsnes caches them: 16 MB of S-CPU " +
  "bus, one byte an address, then 64 KB of SPC700 memory. Bit $20 of a byte says it executed. " +
  "With arms=true the two arm maps follow, the same sizes again: bit 0 of a byte says the " +
  "conditional branch there was taken, bit 1 that it was not, since arms were last cleared.",
  {
    path: z.string().describe("Absolute path of the file to write"),
    arms: z.boolean().default(false).describe("Write the arm maps after the usage maps (default false)"),
  },
  async ({ path, arms }) => shown(await api("POST", "/usage/save", { path, arms }))
);

// The unattended pass over recordings (record.ts)

let pass: Pass | null = null;

server.tool(
  "bsnes_record_start",
  "Start an unattended pass: play each recording to its end, one after another, and keep " +
  "what each ran. Returns at once; the pass runs in this server, so no call is held open " +
  "while a recording plays. bsnes_record_status reports and can wait. For each recording " +
  "the usage maps and the arm maps are cleared (sticky, with arms recorded), the recording " +
  "is played with nothing to stop it, and out_dir gains NAME.usage.bin.gz (the four maps, " +
  "gzipped; or what the reduce command makes of them) and NAME.json (its length in " +
  "frames, the ports, and the log: one entry each time a log point's address executed, " +
  "with the frame counted from the recording's start and the bytes read). pass.json there " +
  "is the pass's state. A recording whose NAME.json says ok is skipped, so a pass that was " +
  "cut short resumes; one that fails is noted and the pass goes on. The pass removes every " +
  "breakpoint first. With fast (default) it runs with the video and audio sync off and " +
  "restores them at its end. Requires a loaded cartridge with power on. With workers the " +
  "pass leaves the running bsnes alone: it starts that many more, each on a port of its " +
  "own with a copy of `rom` under out_dir/workers, shares the recordings among them, and " +
  "ends them when the pass ends; each opens bsnes's windows. The code of the pass " +
  "(record.ts, workers.ts) is read when a pass starts, so a change to it needs no restart " +
  "of this server; a change to a tool's parameters does.",
  {
    movies: z.array(z.string()).optional()
      .describe("Absolute paths of the .bsv files, played in this order"),
    list: z.string().optional()
      .describe("Instead of movies: the absolute path of a text file with one .bsv path a line"),
    out_dir: z.string().describe("Absolute path of the folder to write into; it is made if missing"),
    log_points: z.array(z.object({
      addr: z.string().describe("The S-CPU address whose execution is logged, in hex, as the bus address the code runs at (no mirrors)"),
      read: z.string().describe("The S-CPU bus address to read from at that moment, in hex"),
      count: z.number().int().min(1).max(16).default(1).describe("How many bytes to read (1 to 16)"),
    })).max(8).default([])
      .describe("What to log, without stopping, while each recording plays"),
    fast: z.boolean().default(true).describe("Run with the video and audio sync off (default true)"),
    redo: z.boolean().default(false).describe("Play a recording again though it was played before (default false)"),
    stall_seconds: z.number().int().min(5).max(600).default(30)
      .describe("Give a recording up when no frame has passed for this long (default 30)"),
    reduce: z.array(z.string()).min(1).optional()
      .describe("A command and its arguments, run on each raw file (the usage maps, then the arm maps) as its recording ends, with '{raw}' replaced by the raw file, '{out}' by out_dir/NAME.ran.tsv and '{arms}' by out_dir/NAME.arms.tsv; it writes the ones it is given, and NAME.json names the arms file when '{arms}' was. The raw file is deleted when it returns, and the pass never has more than one on disk. A recording whose command fails is a failure. Omitted: the raw maps are kept gzipped as NAME.usage.bin.gz"),
    workers: z.number().int().min(0).max(32).default(0)
      .describe("How many worker emulators to start and share the recordings among (default 0: the running bsnes plays them all)"),
    rom: z.string().optional()
      .describe("With workers: the absolute path of the ROM each loads a copy of, e.g. the built ROM"),
    base_port: z.number().int().min(1024).max(65000).default(5750)
      .describe("With workers: the debug port of the first; the others follow (default 5750)"),
    ports: z.string().regex(/^[a-z]+\+[a-z]+$/).optional()
      .describe("The controller ports of every run of the pass, as 'port1+port2' by device name, e.g. 'joypad+multitap'. Each emulator's own ports are connected again when the pass ends. Omitted: what out_dir/setup.json says ({\"port1\": ..., \"port2\": ...}), or the ports as they are"),
  },
  async ({ movies, list, out_dir, log_points, fast, redo, stall_seconds, reduce, workers, rom, base_port, ports }) => {
    if (pass && pass.state.running) throw new Error("A pass is already running; see bsnes_record_status.");
    const paths = movies ?? (list ? readFileSync(list, "utf8").split("\n").map(l => l.trim()).filter(Boolean) : []);
    if (!paths.length) throw new Error("No recordings: give movies or list.");
    // read anew for each pass, so the pass's code can change while the server runs
    const stamp = Date.now();
    const record: typeof import("./record.js") = await import(`./record.js?${stamp}`);
    const [port1, port2] = ports ? ports.split("+") : [];
    const options = { movies: paths, outDir: out_dir, points: log_points, fast, redo, stallMs: stall_seconds * 1000, reduce,
                      ports: ports ? { port1, port2 } : undefined };
    if (workers > 0) {
      if (!rom) throw new Error("With workers, give rom: the ROM each loads a copy of.");
      const bsnesPath = process.env.BSNES_PATH;
      if (!bsnesPath) throw new Error("BSNES_PATH is not set: the server cannot start a worker bsnes.");
      const farm: typeof import("./workers.js") = await import(`./workers.js?${stamp}`);
      const started = await farm.startWorkers(workers, bsnesPath, rom, `${out_dir}/workers`, base_port);
      pass = new record.Pass(started.map(w => w.api), options);
      pass.onEnd = () => { for (const w of started) w.kill(); };
    } else {
      recorder.forgetMovie();
      pass = new record.Pass(api as any, options);
    }
    pass.start();
    return shown({ started: true, total: paths.length, out_dir, emulators: Math.max(workers, 1) });
  }
);

server.tool(
  "bsnes_record_status",
  "The state of the unattended pass: running or not, how many recordings are done, " +
  "skipped and failed (each failure with its reason), the recording in hand and its frame, " +
  "the frames played and the seconds run. With wait_seconds it returns when the pass ends, " +
  "or after that long if the pass is still running then.",
  {
    wait_seconds: z.number().min(0).max(600).default(0)
      .describe("Wait up to this long for the pass to end (default 0: answer now)"),
  },
  async ({ wait_seconds }) => {
    if (!pass) throw new Error("No pass has been started in this run of the server.");
    return shown(await pass.wait(wait_seconds));
  }
);

server.tool(
  "bsnes_record_stop",
  "End the unattended pass: the recording in hand is stopped and is not kept, and no other " +
  "is started. What was played stays in out_dir, and a new pass resumes after it.",
  {},
  async () => {
    if (!pass) throw new Error("No pass has been started in this run of the server.");
    pass.stop();
    return shown(await pass.wait(10));
  }
);

// Trace log

server.tool(
  "bsnes_get_trace",
  "Read the trace-log state: the debugger's CPU 'Trace' checkbox (enabled), the " +
  "'Enable trace mask' toolbar button (mask), and the trace socket: listening (Trace " +
  "is on and port 27015 is open) and clientConnected (a trace client such as Diz's " +
  "live capture has connected). " +
  "Does not require paused.",
  {},
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await api("GET", "/trace"), null, 2) }]
  })
);

server.tool(
  "bsnes_set_trace",
  "Turn the CPU trace log on or off, exactly as clicking the debugger's controls does. " +
  "enabled=true starts listening on port 27015 and returns at once; start the trace " +
  "client (Diz's live capture) next, and confirm clientConnected with bsnes_get_trace " +
  "before playing a movie. Emulation stalls if the trace queues fill with no client " +
  "connected. enabled=false first sends everything still queued to the client, then " +
  "closes the socket so the client sees the end of the trace; it blocks until that " +
  "drain is done. mask is applied before enabled. The mask starts empty for every " +
  "capture: turning mask on, or turning enabled on while mask is on, clears the set of " +
  "already-traced addresses. Omitted fields are left unchanged. Does not require " +
  "paused; enabling requires a loaded cartridge. Returns the resulting state.",
  {
    enabled: z.boolean().optional()
      .describe("The CPU 'Trace' checkbox."),
    mask: z.boolean().optional()
      .describe("'Enable trace mask': trace each address only the first time it executes."),
  },
  async ({ enabled, mask }) => ({
    content: [{
      type: "text",
      text: JSON.stringify(
        await api("POST", "/trace", { enabled, mask }),
        null, 2
      )
    }]
  })
);

// CPU registers and disassembly

server.tool(
  "bsnes_get_registers",
  "Read all 65C816 registers (PC, A, X, Y, S, D, DB, P) and processor flags " +
  "(E, N, V, M, X, D, I, Z, C). Requires the emulator to be paused.",
  {},
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await api("GET", "/cpu/registers"), null, 2) }]
  })
);

server.tool(
  "bsnes_set_registers",
  "Write one or more CPU registers or flags. Omit fields to leave them " +
  "unchanged. Pass registers as hex strings (e.g. { pc: 'C0A3F2' }) and " +
  "flags nested under a 'flags' object (e.g. { flags: { m: true } }). " +
  "Requires the emulator to be paused. " + REFUSED_UNLESS_ALLOWED,
  {
    registers: z.record(z.string()).optional()
      .describe("Register values as hex strings: pc, a, x, y, s, d, db, p"),
    flags: z.record(z.boolean()).optional()
      .describe("Flag values as booleans: e, n, v, m, x, d, i, z, c"),
  },
  async ({ registers, flags }) => {
    refuseChange("bsnes_set_registers");
    recorder.noteRunning();
    const answer = await api("PUT", "/cpu/registers", { ...registers, flags });
    await recorder.logChange("bsnes_set_registers", { registers, flags });
    return shown(answer);
  }
);

server.tool(
  "bsnes_disassemble_current",
  "Disassemble ONLY the current instruction (at the current PC), using the " +
  "live M/X state at that PC. There is no look-ahead — to inspect the next " +
  "instruction, step first, then call this again. Reading ahead and decoding " +
  "future instructions statically is not supported because it is unreliable " +
  "across M/X changes. Requires the emulator to be paused. At a labeled entry " +
  "the response also carries a `comment`: the loaded symbol file's first-line " +
  "comment for the function (mirror-canonicalised) -- a live drift-check against " +
  "what the code is doing.",
  {},
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify(
        await api("GET", "/cpu/disassemble"),
        null, 2
      )
    }]
  })
);

// SMP (SPC700 audio CPU) registers, disassembly, and stepping

server.tool(
  "bsnes_smp_get_registers",
  "Read all SPC700 (S-SMP audio CPU) registers (PC 16-bit; A, X, Y, SP 8-bit) " +
  "and PSW flags (N, V, P, B, H, I, Z, C) as hex strings / booleans. The SPC700 " +
  "is the sound CPU that runs the audio driver, separate from the main 65C816. " +
  "Its stack lives in page $01xx. Requires the emulator to be paused.",
  {},
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await api("GET", "/smp/registers"), null, 2) }]
  })
);

server.tool(
  "bsnes_smp_set_registers",
  "Write one or more SPC700 registers or PSW flags. Omit fields to leave them " +
  "unchanged. Pass registers as hex strings (e.g. { pc: '0200' }) and flags " +
  "nested under a 'flags' object (e.g. { flags: { c: true } }). Registers: " +
  "pc, a, x, y, sp, p. Flags: n, v, p, b, h, i, z, c. " +
  "Requires the emulator to be paused. " + REFUSED_UNLESS_ALLOWED,
  {
    registers: z.record(z.string()).optional()
      .describe("Register values as hex strings: pc, a, x, y, sp, p"),
    flags: z.record(z.boolean()).optional()
      .describe("PSW flag values as booleans: n, v, p, b, h, i, z, c"),
  },
  async ({ registers, flags }) => {
    refuseChange("bsnes_smp_set_registers");
    recorder.noteRunning();
    const answer = await api("PUT", "/smp/registers", { ...registers, flags });
    await recorder.logChange("bsnes_smp_set_registers", { registers, flags });
    return shown(answer);
  }
);

server.tool(
  "bsnes_smp_disassemble_current",
  "Disassemble ONLY the current SPC700 instruction (at the current SMP PC). " +
  "There is no look-ahead — to inspect the next instruction, step the SMP " +
  "first, then call this again. Requires the emulator to be paused.",
  {},
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify(await api("GET", "/smp/disassemble"), null, 2)
    }]
  })
);

server.tool(
  "bsnes_smp_step_into",
  "Execute exactly one SPC700 instruction and return the resulting state (both " +
  "cpu and smp blocks). The break lands on the next SMP instruction; the main " +
  "65C816 runs freely in the meantime. Enters subroutines (CALL/PCALL/TCALL). " +
  "Blocks until the step completes.",
  {},
  async () => shown(await recorder.stepped("bsnes_smp_step_into", "step", "smp", "/smp/step/into"))
);

server.tool(
  "bsnes_smp_step_over",
  "Execute one SPC700 instruction, stepping over subroutine calls " +
  "(CALL/PCALL/TCALL) without entering them. Blocks until the step completes.",
  {},
  async () => shown(await recorder.stepped("bsnes_smp_step_over", "step_over", "smp", "/smp/step/over"))
);

server.tool(
  "bsnes_smp_step_out",
  "Run the SPC700 until the current subroutine returns (RET) and return the " +
  "resulting state. Blocks until complete.",
  {},
  async () => shown(await recorder.stepped("bsnes_smp_step_out", "step_out", "smp", "/smp/step/out"))
);

server.tool(
  "bsnes_get_usage",
  "Read per-byte execution history for a range of SNES addresses. Each entry " +
  "shows whether the byte has been read, written, or executed, and the M/X " +
  "flag state at last execution. Useful for confirming code vs data " +
  "boundaries before disassembling.",
  {
    addr: z.string().describe("Start SNES address in hex, e.g. 'C0A3F2'"),
    count: z.number().int().min(1).describe("Number of bytes to return"),
  },
  async ({ addr, count }) => ({
    content: [{
      type: "text",
      text: JSON.stringify(
        await api("GET", `/cpu/usage?addr=${addr}&count=${count}`),
        null, 2
      )
    }]
  })
);

// Memory

server.tool(
  "bsnes_read_memory",
  "Read bytes from a SNES memory bus. " +
  "Sources: cpu (full 24-bit S-CPU bus, use for WRAM/ROM/registers), " +
  "apu (full 16-bit SPC700 bus), apuram (the SPC700's 64 KB RAM — SMP code, " +
  "the $F4-$F7 mailbox ports), dsp (the 128 S-DSP registers), " +
  "vram, oam, cgram, cartrom (raw ROM file), cartram (save RAM). " +
  "Count is capped at 4096. Requires the emulator to be paused. " +
  "Each read is a record of the step log (kind `read`): the bus, the address, the bytes, where " +
  "each CPU is paused, and the movie and frame; the answer's `logged` is the record's seq. " +
  "A cpu read that reaches a register bsnes changes by reading it is refused: the PPU ($2100-$213F), " +
  "the APU ports ($2140-$217F), WMDATA ($2180), JOYSER0/1 ($4016/$4017), RDNMI ($4210) and TIMEUP " +
  "($4211), in banks $00-$3F and $80-$BF.",
  {
    source: z.enum(["cpu", "apu", "apuram", "dsp", "vram", "oam", "cgram", "cartrom", "cartram"])
      .describe("Memory bus to read from"),
    addr: z.string().describe("Start address in hex"),
    count: z.number().int().min(1).max(4096).default(256)
      .describe("Number of bytes to read (default 256, max 4096)"),
  },
  async ({ source, addr, count }) => shown(await recorder.read("bsnes_read_memory", source, addr, count))
);

server.tool(
  "bsnes_dump_memory",
  "Dump a range of memory directly to a binary file on the machine running " +
  "bsnes. Use this instead of bsnes_read_memory for large regions (more than " +
  "a few hundred bytes) — it writes raw bytes to disk with no size cap and " +
  "no data passing through the conversation. Requires the emulator to be " +
  "paused. The file is written on the bsnes host; provide an absolute path. " +
  "Each dump is a record of the step log (kind `dump`): the bus, the address, the count, the " +
  "file, its SHA-256, and its bytes when there are no more than 4096. A cpu dump that reaches a " +
  "register bsnes changes by reading it is refused, as bsnes_read_memory says.",
  {
    source: z.enum(["cpu","apu","apuram","dsp","vram","oam","cgram","cartrom","cartram"])
      .describe("Memory bus to read from (use 'cpu' for WRAM/ROM/registers)"),
    addr: z.string()
      .describe("Start address as a hex string, e.g. '7E8000'"),
    count: z.number().int().min(1).max(0x1000000)
      .describe("Number of bytes to dump"),
    path: z.string()
      .describe("Absolute file path on the bsnes host to write the raw bytes to"),
  },
  async ({ source, addr, count, path }) => shown(await recorder.dump("bsnes_dump_memory", source, addr, count, path))
);

server.tool(
  "bsnes_dump_screen",
  "Write the most recently rendered screen to a PNG file on the bsnes host, " +
  "so you can SEE what is on screen instead of inferring the game's state from " +
  "registers and memory. Use this when you need to know what phase the game is " +
  "in (title, menu, loading, gameplay, a specific screen). Works while paused — " +
  "it captures the last rendered frame. After dumping, read the PNG to view it. " +
  "Provide an absolute host path, conventionally under /render or /tmp.",
  {
    path: z.string()
      .describe("Absolute host path for the PNG, e.g. '/render/screen.png'"),
  },
  async ({ path }) => ({
    content: [{
      type: "text",
      text: JSON.stringify(await api("POST", "/screen/dump", { path }), null, 2)
    }]
  })
);

server.tool(
  "bsnes_write_memory",
  "Write bytes to a SNES memory bus. Limited to 4096 bytes per call. " +
  "Requires the emulator to be paused. Use with care — writes are live " +
  "and immediately affect emulator state. " + REFUSED_UNLESS_ALLOWED,
  {
    source: z.enum(["cpu", "vram", "oam", "cgram", "cartrom", "cartram"])
      .describe("Memory bus to write to"),
    addr: z.string().describe("Start address in hex"),
    data: z.array(z.number().int().min(0).max(255))
      .describe("Byte values to write (0–255 each, max 4096 entries)"),
  },
  async ({ source, addr, data }) => {
    refuseChange("bsnes_write_memory");
    const answer = await api("PUT", `/memory/${source}?addr=${addr}`, { data });
    await recorder.logChange("bsnes_write_memory", { source, addr, data });
    return shown(answer);
  }
);

// Breakpoints

server.tool(
  "bsnes_list_breakpoints",
  "List all currently set breakpoints with their indices, addresses, modes, " +
  "sources, and hit counts. Pass an entry's addr/mode/source to " +
  "bsnes_delete_breakpoint to remove it.",
  {},
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await api("GET", "/breakpoints"), null, 2) }]
  })
);

server.tool(
  "bsnes_add_breakpoint",
  "Add a breakpoint. Set mode to one or more of Exec, Read, Write. " +
  "Source is typically CPUBus for S-CPU code breakpoints; use APURAM to watch " +
  "SPC700 RAM (Exec breaks on SMP code, Read/Write on SMP RAM access) and DSP " +
  "to watch S-DSP register access. " +
  "Optionally specify a data value and comparison operator to break only " +
  "when a specific value is read or written. " +
  "An Exec breakpoint's hit counter can increment without the run pausing " +
  "where you expect; after it fires, read bsnes_get_registers (or " +
  "bsnes_smp_get_registers for APURAM/DSP breakpoints) and confirm the actual " +
  "PC before reasoning. " +
  "Set once=true for a one-shot breakpoint that auto-removes itself the moment " +
  "it fires — ideal for confirming each of many paths exactly once without " +
  "managing deletion, and it can't re-trap. A one-shot is consumed only when it " +
  "FIRES: stepping onto its address with bsnes_step_into / bsnes_step_over leaves " +
  "it armed, so it can fire later or stop a later step_over inside that routine — " +
  "delete it with bsnes_delete_breakpoint after stepping across it.",
  {
    addr: z.string().describe("SNES address in hex, e.g. 'C0A3F2' (or a 16-bit SPC700 address for APURAM/DSP). A list -- addresses separated by commas or spaces, each optionally 'ADDR=N' to give that entry its own data value -- adds one breakpoint per entry with the other fields shared and returns {added: N}. For an Exec breakpoint on a conditional branch the data value selects a direction: 1 = fire only when the branch is about to be taken, 0 = only when it is not. This holds on the S-CPU (CPUBus) and on the SPC700 (APURAM) for the eight branches the flags decide (BPL BMI BVC BVS BCC BCS BNE BEQ); the SPC700's BBS, BBC, CBNE and DBNZ test memory and always count as not taken"),
    mode: z.array(z.enum(["Exec", "Read", "Write"])).min(1)
      .describe("When to trigger: Exec, Read, and/or Write"),
    source: z.enum(["CPUBus", "APURAM", "DSP", "VRAM", "OAM", "CGRAM"]).default("CPUBus")
      .describe("Memory bus to watch (default CPUBus; APURAM = SPC700 RAM, DSP = S-DSP registers)"),
    addrEnd: z.string().optional()
      .describe("End of address range for range breakpoints (optional)"),
    data: z.number().int().min(-1).max(255).default(-1)
      .describe("Data value to match (-1 = any value)"),
    compare: z.enum(["Equal", "NotEqual", "Less", "LessEqual", "Greater", "GreaterEqual"])
      .default("Equal")
      .describe("Comparison operator for data condition (default Equal)"),
    once: z.boolean().default(false)
      .describe("One-shot: auto-remove this breakpoint the moment it fires; stepping onto its address does not consume it (default false)"),
  },
  async ({ addr, mode, source, addrEnd, data, compare, once }) => ({
    content: [{
      type: "text",
      text: JSON.stringify(
        await api("POST", "/breakpoints", { addr, mode, source, addrEnd, data, compare, once }),
        null, 2
      )
    }]
  })
);

server.tool(
  "bsnes_delete_breakpoint",
  "Remove every breakpoint matching an address, exact mode-set, and source. " +
  "Deletes by attributes rather than index, so it needs no lookup and is " +
  "unaffected by the renumbering that follows earlier deletions — ideal for a " +
  "fire-then-remove-by-address loop. Removes all matches and errors if none " +
  "match. To remove every breakpoint at once, use bsnes_clear_breakpoints.",
  {
    addr: z.string()
      .describe("Address in hex, e.g. '07CE' (or a 16-bit SPC700 address for APURAM/DSP)."),
    mode: z.array(z.enum(["Exec", "Read", "Write"])).min(1)
      .describe("Exact mode-set to match: Exec, Read, and/or Write."),
    source: z.enum(["CPUBus", "APURAM", "DSP", "VRAM", "OAM", "CGRAM"]).default("CPUBus")
      .describe("Memory bus of the breakpoint (default CPUBus; APURAM = SPC700 RAM, DSP = S-DSP registers)."),
  },
  async ({ addr, mode, source }) => {
    const qs = new URLSearchParams({ addr, source, mode: mode.join(",") }).toString();
    return {
      content: [{
        type: "text",
        text: JSON.stringify(await api("DELETE", `/breakpoints?${qs}`), null, 2)
      }]
    };
  }
);

server.tool(
  "bsnes_clear_breakpoints",
  "Remove all breakpoints at once.",
  {},
  async () => ({
    content: [{ type: "text", text: JSON.stringify(await api("DELETE", "/breakpoints"), null, 2) }]
  })
);

const transport = new StdioServerTransport();
await server.connect(transport);

// ── Harness-compat shim ──────────────────────────────────────────────────────
// Some Claude Code builds double-JSON-encode SCALAR STRING tool arguments before
// sending them (e.g. addr "C0F90B" arrives as the 8-char value "\"C0F90B\"",
// source "cpu" as "\"cpu\""), which then fails schema validation. This reverses
// exactly ONE extra JSON-string layer on any string leaf at any depth, and ONLY
// when the value is unambiguously a JSON-encoded string (starts and ends with a
// double-quote and parses to a string). It is a no-op on clean values, so it stays
// correct after the harness bug is fixed. Arrays/numbers/objects are recursed into
// but never reinterpreted.
function unmangleToolArg(x: any): any {
  if (typeof x === "string") {
    if (x.length >= 2 && x.charCodeAt(0) === 0x22 && x.charCodeAt(x.length - 1) === 0x22) {
      try {
        const parsed = JSON.parse(x);
        if (typeof parsed === "string") return parsed; // strip one encoding layer only
      } catch { /* genuine string that merely starts/ends with a quote: leave it */ }
    }
    return x;
  }
  if (Array.isArray(x)) return x.map(unmangleToolArg);
  if (x && typeof x === "object") {
    const out: Record<string, any> = {};
    for (const k of Object.keys(x)) out[k] = unmangleToolArg(x[k]);
    return out;
  }
  return x;
}
{
  const t = transport as any;
  const deliver = t.onmessage;
  if (typeof deliver === "function") {
    t.onmessage = (message: any, ...rest: any[]) => {
      try {
        if (message && message.method === "tools/call" && message.params && message.params.arguments) {
          message.params.arguments = unmangleToolArg(message.params.arguments);
        }
      } catch { /* never let the shim break message delivery */ }
      return deliver.call(t, message, ...rest);
    };
  }
}
