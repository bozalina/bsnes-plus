// The unattended pass: play recordings one after another and keep what each one ran.
//
// For each recording the pass clears the usage maps, plays the recording to its end with
// nothing to stop it, and writes two files into the output folder, named for the recording:
//
//   what is kept of the usage maps at the recording's end. The raw maps are 16 MB of S-CPU bus,
//   then 64 KB of SPC700 memory, cleared with "sticky" on, so a byte that executed keeps its
//   executed bit when it is written later. With them the emulator records which way every
//   conditional branch went, in two arm maps of the same sizes (bit 0 on a branch's address:
//   taken; bit 1: not taken), which follow the usage maps in the file. All four are saved to
//   NAME.usage.bin, and then:
//     with a reduce command   the command is run with {raw}, {out} and {arms} in its arguments
//                             replaced by that file, by NAME.ran.tsv and by NAME.arms.tsv; it
//                             writes the ones it is given;
//     with none               NAME.usage.bin.gz, the raw maps gzipped.
//   Either way the raw file is deleted at once, and only one emulator at a time is in this step,
//   so the pass never has more than one raw map on disk and leaves none.
//
//   NAME.json   { movie, path, ok, frames, seconds, port1, port2, polls, impossible,
//               afterEnd, ran or usage, arms, requests }, where arms is there when the
//               reduce command was given {arms}, port1 and port2
//               are the devices that were connected, the three after them say how the
//               recording's answers fitted those devices (GET /movie; Movie in
//               ui-qt/movie/movie.hpp), and requests is the log the log points gave, each
//               entry's frame counted from the recording's start; or { movie, path, ok: false,
//               error }.
//
// A recording is a run under a controller setup: it plays as it was recorded only with the
// devices it was recorded with, and differently with others. A pass connects its ports'
// devices on every emulator before the first recording and connects each emulator's own
// again at its end. A second setup is a second pass, into a folder of its own.
//
// pass.json in the same folder is the pass's state, rewritten after every recording.
//
// No request is held open while a recording plays: the movie is started with wait off and
// asked how far it is every quarter second. The pass runs in the server, so no tool call
// lasts longer than the wait it is given, and a client's timeout cannot cut a recording.
// A recording whose NAME.json says ok is skipped, so a pass that was cut short resumes.
//
// The pass can drive several emulators at once: it is given one debug API for each, and each
// takes the next recording nobody has taken until none is left. A recording is played by one
// emulator, from that emulator's own cleared maps, so its files are the same whichever plays it.
//
// A recording fails, and the pass goes on to the next, when bsnes refuses it, when something
// stops the emulator before its end (its map would be of part of it), or when no frame passes
// for the stall time.
//
// index.ts imports this file anew each time a pass starts, so a change here takes effect at
// the next pass with the server still running.
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { execFile } from "node:child_process";
import { basename, join } from "node:path";

export type Api = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<any>;

export interface LogPoint { addr: string; read: string; count: number }

export interface PassOptions {
  movies: string[];        // absolute paths, played in this order
  outDir: string;
  points: LogPoint[];      // what to log while each recording plays
  fast: boolean;           // run with the video and audio sync off
  redo: boolean;           // play a recording again though its NAME.json says ok
  stallMs: number;         // give a recording up when no frame has passed for this long
  reduce?: string[];       // a command and its arguments, run on each raw map before it is deleted
  // The devices to connect for the pass, by the debug API's names ("joypad", "multitap",
  // "none"). Not given here, they are read from setup.json in the output folder if it is
  // there; with neither, each emulator's ports are left as they are.
  ports?: Ports;
}

export interface Ports { port1?: string; port2?: string }

export interface PassState {
  running: boolean;
  stopped: boolean;        // ended by stop(), with recordings left
  emulators: number;
  total: number;
  done: number;            // played to the end in this pass
  skipped: number;         // already played by an earlier pass
  failed: { movie: string; error: string }[];
  playing: { movie: string; frames: number }[];     // the recordings in hand, and how far each is
  framesPlayed: number;    // the frames of every recording this pass finished
  seconds: number;         // how long the pass has run
  error?: string;          // what ended the pass itself, or one emulator's part in it
}

export interface Deps {
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  run?: (argv: string[]) => Promise<void>;       // runs the reduce command; rejects when it fails
}

/** Runs a command to its end; rejects with the end of what it printed when it exits with an error. */
function runCommand(argv: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (!error) return resolve();
      reject(new Error(`${basename(argv[0])} failed: ${(stderr || stdout || error.message).trim().slice(-300)}`));
    });
  });
}

const POLL_MS = 250;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The name a recording's files carry: its file name without the folder or `.bsv`. */
export function outputName(moviePath: string): string {
  return basename(moviePath).replace(/\.bsv$/i, "");
}

export class Pass {
  state: PassState;
  /** Called once when the pass has ended, whatever ended it. */
  onEnd: (() => void | Promise<void>) | null = null;
  private apis: Api[];
  private next = 0;                     // the first recording no emulator has taken
  private stopping = false;
  private finished: Promise<void> | null = null;
  private startedAt = 0;
  private deps: Deps;
  private mapTurn: Promise<void> = Promise.resolve();   // the emulator whose raw map is on disk

  constructor(api: Api | Api[], private options: PassOptions, deps?: Deps) {
    this.apis = Array.isArray(api) ? api : [api];
    this.deps = { run: runCommand, ...(deps ?? { sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => Date.now() }) };
    this.state = { running: false, stopped: false, emulators: this.apis.length, total: options.movies.length, done: 0,
                   skipped: 0, failed: [], playing: [], framesPlayed: 0, seconds: 0 };
  }

  /** Starts the pass and returns at once. */
  start(): void {
    if (!this.finished) this.finished = this.run();
  }

  /** Ends the pass: the recordings in hand are stopped and not kept. */
  stop(): void { this.stopping = true; }

  /** The state when the pass ends, or after `seconds` if it is still running then. */
  async wait(seconds: number): Promise<PassState> {
    if (this.finished && this.state.running) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>(r => { timer = setTimeout(r, seconds * 1000); });
      await Promise.race([this.finished, timeout]);
      clearTimeout(timer);
    }
    return this.snapshot();
  }

  snapshot(): PassState {
    if (this.state.running) this.state.seconds = Math.round((this.deps.now() - this.startedAt) / 1000);
    return { ...this.state, failed: [...this.state.failed], playing: this.state.playing.map(p => ({ ...p })) };
  }

  async run(): Promise<void> {
    const { options, state } = this;
    this.startedAt = this.deps.now();
    state.running = true;
    try {
      mkdirSync(options.outDir, { recursive: true });
      await Promise.all(this.apis.map(api => this.drive(api)));
      if (this.stopping && this.next < options.movies.length) state.stopped = true;
    } catch (e) {
      state.error ??= message(e);
    } finally {
      state.seconds = Math.round((this.deps.now() - this.startedAt) / 1000);
      state.playing = [];
      state.running = false;
      try { this.writeState(); } catch (e) { state.error ??= message(e); }
      try { await this.onEnd?.(); } catch (e) { state.error ??= message(e); }
    }
  }

  /** One emulator's part: set it up, play recordings until none is left, put it back. */
  private async drive(api: Api): Promise<void> {
    const { options, state } = this;
    let found: Ports | null = null;       // the emulator's own ports, when the pass changed them
    try {
      const ports = this.ports();
      if (ports) {
        found = await api("GET", "/ports");
        await api("PUT", "/ports", ports);
      }
      // A worker just started is running the game from reset. Paused, nothing executes between
      // a clear of the maps and the start of the recording they are cleared for.
      await api("POST", "/break");
      await api("DELETE", "/breakpoints");
      await api("DELETE", "/logpoints");
      for (const point of options.points) await api("POST", "/logpoints", point);
      if (options.fast) await api("PUT", "/sync", { video: false, audio: false });
      while (!this.stopping && this.next < options.movies.length) {
        const movie = options.movies[this.next++];
        const name = outputName(movie);
        const record = join(options.outDir, `${name}.json`);
        if (!options.redo && this.playedBefore(record)) { state.skipped += 1; continue; }
        const playing = { movie: basename(movie), frames: 0 };
        state.playing.push(playing);
        const began = this.deps.now();
        try {
          const result = await this.playOne(api, movie, name, playing);
          if (result === null) { state.stopped = true; break; }
          writeFileSync(record, JSON.stringify({ movie: basename(movie), path: movie, ok: true, ...result,
                                                 seconds: Math.round((this.deps.now() - began) / 1000) }) + "\n");
          state.done += 1;
          state.framesPlayed += result.frames;
        } catch (e) {
          state.failed.push({ movie: basename(movie), error: message(e) });
          writeFileSync(record, JSON.stringify({ movie: basename(movie), path: movie, ok: false, error: message(e) }) + "\n");
          // an emulator that no longer answers must not take the rest of the recordings down with it
          await api("GET", "/movie");
        } finally {
          state.playing.splice(state.playing.indexOf(playing), 1);
        }
        this.writeState();
      }
    } catch (e) {
      state.error ??= message(e);       // this emulator is out; the others go on
    } finally {
      // put the emulator back as it was found, whatever ended its part
      for (const [method, path, body] of [["POST", "/usage/sticky", { on: false }], ["POST", "/usage/arms", { on: false }],
                                          ["DELETE", "/logpoints", undefined],
                                          ...(options.fast ? [["PUT", "/sync", {}]] : []),
                                          ...(found ? [["PUT", "/ports", { port1: found.port1, port2: found.port2 }]] : []),
                                         ] as [any, string, unknown][]) {
        try { await api(method, path, body); } catch (e) { state.error ??= message(e); }
      }
    }
  }

  /** The ports of the pass: its option, or else what setup.json in the output folder says. */
  private ports(): Ports | null {
    if (this.options.ports) return this.options.ports;
    const file = join(this.options.outDir, "setup.json");
    if (!existsSync(file)) return null;
    const { port1, port2 } = JSON.parse(readFileSync(file, "utf8"));
    return { port1, port2 };
  }

  private playedBefore(record: string): boolean {
    if (!existsSync(record)) return false;
    try { return JSON.parse(readFileSync(record, "utf8")).ok === true; } catch { return false; }
  }

  private writeState(): void {
    writeFileSync(join(this.options.outDir, "pass.json"), JSON.stringify(this.snapshot(), null, 2) + "\n");
  }

  /** Plays one recording to its end and writes its map. Null when the pass was told to stop. */
  private async playOne(api: Api, movie: string, name: string, playing: { frames: number }) {
    const { options } = this;
    await api("POST", "/usage/clear", { sticky: true, arms: true });
    await api("DELETE", "/log");
    const started = await api("POST", "/movie/play", { path: movie, wait: false });
    const startFrame: number = started.startFrame;
    let last = -1, lastMoved = this.deps.now(), at: any;
    for (;;) {
      await this.deps.sleep(POLL_MS);
      at = await api("GET", "/movie");
      playing.frames = at.frames;
      if (!at.playing) break;
      if (this.stopping) { await api("POST", "/movie/stop"); return null; }
      if (at.paused) {
        await api("POST", "/movie/stop");
        let why = "";
        try { const s = await api("GET", "/status"); why = ` (${s.breakEvent} at ${s.opcodeAddr})`; } catch { /* the frame says enough */ }
        throw new Error(`stopped at frame ${at.frames} of the recording, before its end${why}`);
      }
      if (at.frames !== last) { last = at.frames; lastMoved = this.deps.now(); }
      else if (this.deps.now() - lastMoved >= options.stallMs) {
        await api("POST", "/movie/stop");
        throw new Error(`no frame for ${Math.round(options.stallMs / 1000)} s at frame ${at.frames}`);
      }
    }
    // the recording ran out of input; the emulator pauses at the end of that frame
    for (let i = 0; i < 40 && !at.paused; i++) { await this.deps.sleep(POLL_MS / 2); at = await api("GET", "/movie"); }
    const log: { frame: number; pc: string; data: number[] }[] = await api("GET", "/log");
    const kept = await this.keepMap(api, name);
    let bytes = 0;
    try { bytes = statSync(movie).size; } catch { /* a recording the server cannot stat still played */ }
    return { frames: at.frames as number, bytes, port1: at.port1, port2: at.port2,
             polls: at.polls, impossible: at.impossible, afterEnd: at.afterEnd,
             ...kept,
             requests: log.map(e => ({ frame: e.frame - startFrame, pc: e.pc, data: e.data })) };
  }

  /**
   * Saves an emulator's usage maps to a raw file, makes what is kept of it, and deletes it.
   * One emulator at a time: the others wait, so the pass never has two raw maps on disk.
   */
  private async keepMap(api: Api, name: string): Promise<{ ran: string; arms?: string } | { usage: string }> {
    const { options } = this;
    const turn = this.mapTurn;
    let done!: () => void;
    this.mapTurn = new Promise<void>(r => { done = r; });
    await turn;
    const raw = join(options.outDir, `${name}.usage.bin`);
    try {
      await api("POST", "/usage/save", { path: raw, arms: true });
      if (options.reduce) {
        const out = join(options.outDir, `${name}.ran.tsv`);
        const arms = join(options.outDir, `${name}.arms.tsv`);
        await this.deps.run!(options.reduce.map(a => (a === "{raw}" ? raw : a === "{out}" ? out : a === "{arms}" ? arms : a)));
        return options.reduce.includes("{arms}") ? { ran: `${name}.ran.tsv`, arms: `${name}.arms.tsv` }
                                                 : { ran: `${name}.ran.tsv` };
      }
      writeFileSync(`${raw}.gz`, gzipSync(readFileSync(raw)));
      return { usage: `${name}.usage.bin.gz` };
    } finally {
      try { unlinkSync(raw); } catch { /* never written */ }
      done();
    }
  }
}
