// The unattended pass: play recordings one after another and keep what each one ran.
//
// For each recording the pass clears the usage maps, plays the recording to its end with
// nothing to stop it, and writes two files into the output folder, named for the recording:
//
//   NAME.usage.bin.gz   the usage maps at the recording's end, gzipped: 16 MB of S-CPU bus,
//                       then 64 KB of SPC700 memory. The maps are cleared with "sticky" on, so
//                       a byte that executed keeps its executed bit when it is written later.
//   NAME.json           { movie, path, ok, frames, seconds, port1, port2, usage, requests },
//                       where requests is the log the log points gave, each entry's frame
//                       counted from the recording's start; or { movie, path, ok: false, error }.
//
// pass.json in the same folder is the pass's state, rewritten after every recording.
//
// No request is held open while a recording plays: the movie is started with wait off and
// asked how far it is every quarter second. The pass runs in the server, so no tool call
// lasts longer than the wait it is given, and a client's timeout cannot cut a recording.
// A recording whose NAME.json says ok is skipped, so a pass that was cut short resumes.
//
// A recording fails, and the pass goes on to the next, when bsnes refuses it, when something
// stops the emulator before its end (its map would be of part of it), or when no frame passes
// for the stall time.
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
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
}

export interface PassState {
  running: boolean;
  stopped: boolean;        // ended by stop(), with recordings left
  total: number;
  done: number;            // played to the end in this pass
  skipped: number;         // already played by an earlier pass
  failed: { movie: string; error: string }[];
  current: string | null;
  frames: number;          // how far the current recording is
  framesPlayed: number;    // the frames of every recording this pass finished
  seconds: number;         // how long the pass has run
  error?: string;          // what ended the pass itself, if anything did
}

export interface Deps { sleep: (ms: number) => Promise<void>; now: () => number }

const POLL_MS = 250;

/** The name a recording's files carry: its file name without the folder or `.bsv`. */
export function outputName(moviePath: string): string {
  return basename(moviePath).replace(/\.bsv$/i, "");
}

export class Pass {
  state: PassState;
  private stopping = false;
  private finished: Promise<void> | null = null;
  private startedAt = 0;
  private deps: Deps;

  constructor(private api: Api, private options: PassOptions, deps?: Deps) {
    this.deps = deps ?? { sleep: ms => new Promise(r => setTimeout(r, ms)), now: () => Date.now() };
    this.state = { running: false, stopped: false, total: options.movies.length, done: 0, skipped: 0, failed: [],
                   current: null, frames: 0, framesPlayed: 0, seconds: 0 };
  }

  /** Starts the pass and returns at once. */
  start(): void {
    if (!this.finished) this.finished = this.run();
  }

  /** Ends the pass after the recording in hand is stopped. */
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
    return { ...this.state, failed: [...this.state.failed] };
  }

  async run(): Promise<void> {
    const { api, options, state } = this;
    this.startedAt = this.deps.now();
    state.running = true;
    mkdirSync(options.outDir, { recursive: true });
    try {
      await api("DELETE", "/breakpoints");
      await api("DELETE", "/logpoints");
      for (const point of options.points) await api("POST", "/logpoints", point);
      if (options.fast) await api("PUT", "/sync", { video: false, audio: false });
      for (const movie of options.movies) {
        if (this.stopping) { state.stopped = true; break; }
        const name = outputName(movie);
        const record = join(options.outDir, `${name}.json`);
        if (!options.redo && this.playedBefore(record)) { state.skipped += 1; continue; }
        state.current = basename(movie);
        state.frames = 0;
        const began = this.deps.now();
        try {
          const result = await this.playOne(movie, name);
          if (result === null) { state.stopped = true; break; }
          writeFileSync(record, JSON.stringify({ movie: basename(movie), path: movie, ok: true, ...result,
                                                 seconds: Math.round((this.deps.now() - began) / 1000) }) + "\n");
          state.done += 1;
          state.framesPlayed += result.frames;
        } catch (e) {
          const error = e instanceof Error ? e.message : String(e);
          state.failed.push({ movie: basename(movie), error });
          writeFileSync(record, JSON.stringify({ movie: basename(movie), path: movie, ok: false, error }) + "\n");
        }
        this.writeState();
      }
    } catch (e) {
      state.error = e instanceof Error ? e.message : String(e);
    } finally {
      // put bsnes back as it was found, whatever ended the pass
      for (const [method, path, body] of [["POST", "/usage/sticky", { on: false }], ["DELETE", "/logpoints", undefined],
                                          ...(options.fast ? [["PUT", "/sync", {}]] : [])] as [any, string, unknown][]) {
        try { await api(method, path, body); } catch (e) { state.error ??= e instanceof Error ? e.message : String(e); }
      }
      state.seconds = Math.round((this.deps.now() - this.startedAt) / 1000);
      state.current = null;
      state.running = false;
      this.writeState();
    }
  }

  private playedBefore(record: string): boolean {
    if (!existsSync(record)) return false;
    try { return JSON.parse(readFileSync(record, "utf8")).ok === true; } catch { return false; }
  }

  private writeState(): void {
    writeFileSync(join(this.options.outDir, "pass.json"), JSON.stringify(this.snapshot(), null, 2) + "\n");
  }

  /** Plays one recording to its end and writes its map. Null when the pass was told to stop. */
  private async playOne(movie: string, name: string) {
    const { api, options, state } = this;
    await api("POST", "/usage/clear", { sticky: true });
    await api("DELETE", "/log");
    const started = await api("POST", "/movie/play", { path: movie, wait: false });
    const startFrame: number = started.startFrame;
    let last = -1, lastMoved = this.deps.now(), at: any;
    for (;;) {
      await this.deps.sleep(POLL_MS);
      at = await api("GET", "/movie");
      state.frames = at.frames;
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
    const raw = join(options.outDir, `${name}.usage.bin`);
    await api("POST", "/usage/save", { path: raw });
    writeFileSync(`${raw}.gz`, gzipSync(readFileSync(raw)));
    unlinkSync(raw);
    let bytes = 0;
    try { bytes = statSync(movie).size; } catch { /* a recording the server cannot stat still played */ }
    return { frames: at.frames as number, bytes, port1: at.port1, port2: at.port2, usage: `${name}.usage.bin.gz`,
             requests: log.map(e => ({ frame: e.frame - startFrame, pc: e.pc, data: e.data })) };
  }
}
