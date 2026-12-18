// The step log: a record, appended to a file, for every answer of the debug API that says where a CPU
// is. A session that walks code by hand fills the log by stepping; nothing is typed into it.
//
// The file is JSON Lines, one record a line. BSNES_STEP_LOG_DIR in the environment names a directory
// of logs: each server run writes a file of its own there, named for the time the run started
// (UTC), YYYYMMDD-HHMMSS.jsonl. Without it, BSNES_STEP_LOG names one file that every run appends to.
// With neither set nothing is logged and every tool works as before.
//
// A record:
//
//   seq         the record's number in the file, counting from 1. A server that appends to a file
//               goes on from its last record, so the order of records in a file is their seq.
//   time        when it was written (UTC, ISO 8601)
//   session     when the server that wrote it started: one value per server run
//   tool        the MCP tool whose answer this is
//   kind        step        one single step: exactly one instruction of `cpu` was asked for
//               step_over   a step over (a call runs to its return)
//               step_out    a run to the return of the current routine
//               run_to      a run to the next vblank, hblank, NMI or IRQ (`until` says which)
//               break       the emulator was paused on request
//               stop        a paused status: a breakpoint hit, or any other pause, seen by polling
//               movie_stop  a movie stopped at a breakpoint
//               movie_end   a movie played to its end
//               movie_start a movie started and left playing (bsnes_play_movie with wait false);
//                           every answer of bsnes_play_movie is one record of these three
//               reset       a soft reset (bsnes_reset)
//               power_cycle a power cycle (bsnes_power_cycle)
//               reload      the cartridge loaded again from its file (bsnes_reload)
//               cartridge_load
//                           a cartridge loaded from a file (bsnes_load_cartridge), with `path`
//               read        memory read at a stop (bsnes_read_memory)
//               dump        memory dumped to a file at a stop (bsnes_dump_memory)
//               change      a call that put values in the machine, which the server allowed
//                           because its environment had BSNES_ALLOW_MACHINE_CHANGES=1 (guard.ts):
//                           `args` holds what the call was given, and `at`, `smp_at`, the movie
//                           and the frame say where and when. What runs after it is not the game's
//                           own execution from where the movie or the power-on started
//               Only `step` is a single step. A step made by bsnes_step_run is a `step` like any
//               other, with via = "run". A read, a dump and a change move no CPU: they have no cpu, pc or
//               next, so what reads the log for where execution went reads nothing from them.
//   source, addr, count, bytes
//               for read and dump: the bus, the first address as bsnes gave it, how many bytes, and
//               the bytes in hex, in address order. A dump has bytes only when there are no more than
//               4096, and has `path`, the file bsnes wrote, and `sha256`, the hash of what the file
//               held when the server read it back; neither, when the file is on another machine.
//               A read that bsnes refuses (the emulator running) is not logged, and neither is one
//               the server refuses because it reaches a register a read changes (registers.ts).
//   at, at_line, smp_at
//               for read and dump: where the S-CPU is paused (its address and disassembly line), and
//               where the SPC700 is
//   cpu         "cpu" (the S-CPU) or "smp" (the SPC700): the CPU the record is about
//   event       the break event the answer carried: CPUStep, SMPStep, BreakpointHit or None. A single
//               step that ran as asked has CPUStep (SMPStep on the SPC700); any other event means
//               something else ended it.
//   pc, bytes, line, regs
//               for step, step_over, step_out and run_to: the instruction the command started on (its
//               address, its bytes in hex, its disassembly line) and the registers before it executed
//   mem         for step and step_over: what the instruction at pc read and wrote, a byte at a time
//               in the order it made the accesses, each {"read": address} or {"write": address} with
//               "value": the byte, addresses as the bus gave them. bsnes records each access as the
//               instruction makes it, so nothing is read for the log, and a register that changes
//               when it is read is read only by the instruction itself. The instruction's own fetches
//               are not in it, nor an interrupt's entry, nor a DMA. An empty list: it touched no
//               memory. Absent when bsnes gave no accesses of that instruction: a step over a call,
//               whose accesses are the return's; a step a breakpoint cut short before it ran; a
//               bsnes older than the access log, or a log written before it.
//   mem_overflow
//               true when the instruction made more accesses than bsnes keeps (32), the first 32 in mem
//   next, next_line, next_regs
//               where that CPU is afterwards: the address of the instruction it will execute next, that
//               instruction's disassembly line, and the registers there
//   breakpoint  the breakpoint that fired, when one did
//   movie, frame
//               the movie last played through this server, and the frames since it began. Absent when
//               no movie has been played since the last reset, power cycle or cartridge or state load.
//   ports       with a movie: the devices on the two controller ports when it was started, as
//               `joypad+multitap`. A movie and its ports are one run: the same movie on other ports
//               plays out differently. Absent when bsnes did not say.
//   frame_total frames since bsnes started
//
// Addresses are as the emulator gives them: an S-CPU address may be a mirror ($00:8000 for $C0:8000).
// canonical() below maps one to the address a listing uses.
import { appendFileSync, existsSync, mkdirSync, openSync, readSync, readFileSync, closeSync, fstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { refusal } from "./registers.js";
import type { Gate } from "./gate.js";

export type Cpu = "cpu" | "smp";
export type Api = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<any>;

/** The address an S-CPU address reaches, as a listing writes it: ROM in $C0-$FF, work RAM in $7E-$7F. */
export function canonical(addr: number): number {
  const bank = (addr >> 16) & 0xFF, off = addr & 0xFFFF;
  if (bank === 0x7E || bank === 0x7F) return addr & 0xFFFFFF;
  const system = bank <= 0x3F || (bank >= 0x80 && bank <= 0xBF);     // banks with RAM and registers below $8000
  if (system && off < 0x2000) return 0x7E0000 | off;
  if (system && off < 0x8000) return addr & 0xFFFFFF;                // registers, save memory: itself
  return 0xC00000 | ((bank & 0x3F) << 16) | off;
}

/** True for an instruction that calls a subroutine. */
export function isCall(cpu: Cpu, opcode: number): boolean {
  if (cpu === "cpu") return opcode === 0x20 || opcode === 0x22 || opcode === 0xFC;      // JSR, JSL, JSR (abs,X)
  return opcode === 0x3F || opcode === 0x4F || (opcode & 0x0F) === 0x01;                // CALL, PCALL, TCALL n
}

/** True for an instruction that returns from a subroutine or an interrupt. */
export function isReturn(cpu: Cpu, opcode: number): boolean {
  if (cpu === "cpu") return opcode === 0x60 || opcode === 0x6B || opcode === 0x40;      // RTS, RTL, RTI
  return opcode === 0x6F || opcode === 0x7F;                                            // RET, RETI
}

const hexBytes = (bytes: number[]) => bytes.map(b => b.toString(16).toUpperCase().padStart(2, "0")).join("");

/** The file, in a directory of logs, of the server run that started at `start`. */
export function sessionLogPath(dir: string, start: Date): string {
  const [date, time] = start.toISOString().split("T");              // 2026-12-10, 19:03:58.768Z
  return join(dir, `${date.replace(/-/g, "")}-${time.slice(0, 8).replace(/:/g, "")}.jsonl`);
}

/** The log file. append() never throws: a tool's answer does not depend on the log. */
export class StepLog {
  private seq = 0;
  private readonly session: string;
  private needsNewline = false;

  /** The log of this server run in a directory of logs. */
  static inDirectory(dir: string, now: () => Date = () => new Date()): StepLog {
    const start = now();
    return new StepLog(sessionLogPath(dir, start), now, start);
  }

  constructor(private readonly path: string | undefined, private readonly now: () => Date = () => new Date(),
              start?: Date) {
    this.session = (start ?? this.now()).toISOString();
    if (!path) return;
    try {
      if (existsSync(path)) this.readTail(path);
    } catch { /* an unreadable file: start numbering again rather than fail */ }
  }

  /** The seq of the last whole record, and whether the file ends in the middle of a line. */
  private readTail(path: string): void {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      const want = Math.min(size, 1 << 16);
      const buf = Buffer.alloc(want);
      readSync(fd, buf, 0, want, size - want);
      const text = buf.toString("utf8");
      this.needsNewline = want > 0 && !text.endsWith("\n");
      for (const line of text.split("\n").reverse()) {
        try {
          const seq = JSON.parse(line).seq;
          if (Number.isInteger(seq)) { this.seq = seq; break; }
        } catch { /* a cut line, or the first line of the tail read from its middle */ }
      }
    } finally { closeSync(fd); }
  }

  /** Appends one record and returns it as written, or null when nothing is logged. */
  append(fields: Record<string, unknown>): Record<string, unknown> | null {
    if (!this.path) return null;
    try {
      const record = { seq: this.seq + 1, time: this.now().toISOString(), session: this.session, ...fields };
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, (this.needsNewline ? "\n" : "") + JSON.stringify(record) + "\n", "utf8");
      this.needsNewline = false;
      this.seq += 1;
      return record;
    } catch {
      return null;
    }
  }
}

/** Which CPU a paused answer is about: the SPC700 for its own step or a breakpoint on its memory. */
function cpuOfStop(answer: any): Cpu {
  if (answer?.breakEvent === "SMPStep") return "smp";
  const source = answer?.breakpoint?.source;
  if (answer?.breakEvent === "BreakpointHit" && (source === "APURAM" || source === "DSP")) return "smp";
  return "cpu";
}

/**
 * The ports a recording was made with, from a manifest's text: a table with a header row whose
 * columns include `movie` (a file name), `port1` and `port2` (devices by the debug API's
 * names), separated by tabs. Null when the recording has no row or its row names no ports.
 */
export function manifestPorts(manifest: string, moviePath: string): { port1: string; port2: string } | null {
  const lines = manifest.split("\n");
  const header = lines[0].split("\t");
  const [movie, one, two] = ["movie", "port1", "port2"].map(name => header.indexOf(name));
  if (movie < 0 || one < 0 || two < 0) return null;
  const name = basename(moviePath);
  for (const line of lines.slice(1)) {
    const cells = line.split("\t");
    if (cells[movie] === name) return cells[one] && cells[two] ? { port1: cells[one], port2: cells[two] } : null;
  }
  return null;
}

/**
 * The ports a movie is played on: the ones the call names (`port1+port2`), else the manifest's
 * for the movie, else a joypad alone. A movie never plays on whatever ports the emulator was
 * left with: what it reaches depends on them, so a run has to name them.
 */
export function playPorts(given: string | undefined, manifest: string | null, moviePath: string): { port1: string; port2: string } {
  if (given) {
    const [port1, port2] = given.split("+");
    return { port1, port2 };
  }
  return (manifest !== null ? manifestPorts(manifest, moviePath) : null) ?? { port1: "joypad", port2: "none" };
}

/** Throws the refusal of a read that reaches a register bsnes changes by reading it. An address
 *  that is no hex number is left to bsnes, which refuses it. */
function refuseRegisters(tool: string, source: string, addr: string, count: number): void {
  const at = parseInt(addr, 16);
  if (Number.isNaN(at)) return;
  const text = refusal(tool, source, at, count);
  if (text) throw new Error(text);
}

/** A record's mem as a run's line shows it: ` | r 7E0012=34 w 7E2000=35`, or nothing for none. */
export function memText(mem: unknown): string {
  if (!Array.isArray(mem) || mem.length === 0) return "";
  return " | " + mem.map((a: any) => (a.write !== undefined ? `w ${a.write}` : `r ${a.read}`) + `=${a.value}`).join(" ");
}

export interface RunOptions { cpu: Cpu; count: number; lo?: string; hi?: string; over_calls?: boolean }
export interface RunResult { steps: number; stopped: string; lines: string[]; next: string }

/** Turns answers of the debug API into log records, and makes the stepping calls that need two. */
export class Recorder {
  private movie: { path: string; startFrame: number; ports?: string } | null = null;
  private expectStop = true;                       // the emulator may have moved since the last record
  private last: Partial<Record<Cpu, string>> = {};

  /** gate: what refuses a single step, a step run and a step over (gate.ts), when there is one. */
  constructor(private readonly api: Api, private readonly log: StepLog, private readonly gate?: Gate) {}

  /** A reset, power cycle, or cartridge or state load: the movie is no longer what is playing. */
  forgetMovie(): void { this.movie = null; this.expectStop = true; }

  /** The emulator was let run, or its state was changed: the next paused status is news. */
  noteRunning(): void { this.expectStop = true; }

  private after(cpu: Cpu, answer: any): Record<string, unknown> {
    const out: Record<string, unknown> = cpu === "cpu"
      ? { next: answer?.opcodeAddr, next_line: answer?.disasm, next_regs: answer?.cpu?.registers }
      : { next: answer?.smpOpcodeAddr ?? answer?.smp?.registers?.pc, next_line: answer?.smpDisasm, next_regs: answer?.smp?.registers };
    if (answer?.breakpoint) out.breakpoint = answer.breakpoint;
    return { ...out, ...this.when(answer) };
  }

  /** The movie, the frame within it, its ports and the frames since bsnes started, from an answer's frame. */
  private when(answer: any): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (typeof answer?.frame === "number") {
      if (this.movie) {
        out.movie = this.movie.path;
        out.frame = answer.frame - this.movie.startFrame;
        if (this.movie.ports) out.ports = this.movie.ports;
      }
      out.frame_total = answer.frame;
    }
    return out;
  }

  /**
   * What the instruction at `pc` read and wrote, from a stepping answer: its `access` (the
   * S-CPU's) or `smpAccess`, when bsnes says the accesses are that instruction's. A step over a
   * call ends on the callee's return, and its accesses are the return's: then nothing. bsnes
   * records each access as the instruction makes it, so nothing is read here or there.
   */
  private memOf(cpu: Cpu, answer: any, pc: string): Record<string, unknown> {
    const log = cpu === "cpu" ? answer?.access : answer?.smpAccess;
    if (!log || !Array.isArray(log.accesses) || parseInt(String(log.pc), 16) !== parseInt(pc, 16)) return {};
    return { mem: log.accesses, ...(log.overflow ? { mem_overflow: true } : {}) };
  }

  private write(cpu: Cpu, fields: Record<string, unknown>): void {
    this.log.append(fields);
    if ((fields.kind === "step" || fields.kind === "step_over") && fields.event === (cpu === "cpu" ? "CPUStep" : "SMPStep"))
      this.gate?.stepped(cpu, String(fields.pc));
    this.last[cpu] = `${fields.next}/${fields.event}`;
    this.expectStop = false;
  }

  /** The instruction `cpu` is about to execute, and its registers. */
  private async before(cpu: Cpu): Promise<{ pc: string; bytes: string; line: string; regs: Record<string, unknown>; opcode: number; comment?: string }> {
    const ins = await this.api("GET", `/${cpu}/disassemble`);
    const state = await this.api("GET", `/${cpu}/registers`);
    const regs: Record<string, unknown> = { ...state.registers };
    if (cpu === "cpu") regs.e = state.flags?.e ? 1 : 0;
    return { pc: String(ins.addr).toUpperCase(), bytes: hexBytes(ins.bytes ?? []), line: ins.text, regs,
             opcode: (ins.bytes ?? [0])[0], comment: ins.comment };
  }

  /** Makes one stepping call and logs it: what it started on, and where the CPU is afterwards. */
  async stepped(tool: string, kind: "step" | "step_over" | "step_out" | "run_to", cpu: Cpu, path: string,
                extra: Record<string, unknown> = {}): Promise<any> {
    let b: Awaited<ReturnType<Recorder["before"]>> | null = null;
    try { b = await this.before(cpu); } catch { /* not paused: let the step itself say so */ }
    if (kind === "step" || kind === "step_over") await this.gate?.check(tool, cpu, b?.pc);
    const answer = await this.api("POST", path);
    if (b) {
      const mem = kind === "step" || kind === "step_over" ? this.memOf(cpu, answer, b.pc) : {};
      this.write(cpu, { tool, kind, cpu, event: answer?.breakEvent, pc: b.pc, bytes: b.bytes, line: b.line, regs: b.regs,
                        ...mem, ...this.after(cpu, answer), ...extra });
    }
    return answer;
  }

  /** bsnes_break's answer. Only the S-CPU: the SPC700 runs on after a plain break. */
  logBreak(tool: string, answer: any): void {
    if (!answer?.opcodeAddr) return;
    this.write("cpu", { tool, kind: "break", cpu: "cpu", event: answer.breakEvent, ...this.after("cpu", answer) });
  }

  /** bsnes_get_status's answer: a record the first time a pause is seen, none while nothing moved. */
  logStatus(tool: string, answer: any): void {
    if (!answer?.paused) { if (answer?.paused === false) this.expectStop = true; return; }
    if (!answer.opcodeAddr) return;
    const cpu = cpuOfStop(answer);
    const fields: Record<string, unknown> = { tool, kind: "stop", cpu, event: answer.breakEvent, ...this.after(cpu, answer) };
    if (!this.expectStop && this.last[cpu] === `${fields.next}/${fields.event}`) return;
    this.write(cpu, fields);
  }

  /** bsnes_play_movie's answer: the movie becomes the one playing, and its stop or its end is logged. */
  logMovie(tool: string, answer: any): void {
    if (typeof answer?.played !== "string") return;
    this.movie = { path: answer.played, startFrame: typeof answer.startFrame === "number" ? answer.startFrame : 0 };
    if (typeof answer.port1 === "string" && typeof answer.port2 === "string") this.movie.ports = `${answer.port1}+${answer.port2}`;
    if (!answer.opcodeAddr) {
      // started and left playing: the start is the record, as the stop or the end is otherwise
      this.log.append({ tool, kind: "movie_start", ...this.when({ frame: this.movie.startFrame }) });
      this.expectStop = true;
      return;
    }
    const cpu = answer.stopped === "breakpoint" ? cpuOfStop(answer) : "cpu";
    this.write(cpu, { tool, kind: answer.stopped === "breakpoint" ? "movie_stop" : "movie_end", cpu, event: answer.breakEvent,
                      ...this.after(cpu, answer) });
  }

  /**
   * Where each CPU is paused, and when, for a record of a read: the status bsnes gives right after
   * it. A read needs the emulator paused, so nothing ran between the read and the status.
   */
  private async pausedAt(): Promise<Record<string, unknown>> {
    let status: any = null;
    try { status = await this.api("GET", "/status"); } catch { return {}; }
    if (!status?.paused) return {};
    return { at: status.opcodeAddr, at_line: status.disasm, smp_at: status.smpOpcodeAddr, ...this.when(status) };
  }

  /**
   * Logs a restart that bsnes has made: a reset or a power cycle, where the machine starts again
   * as its hardware does, or a reload or a load of a cartridge, which powers it on from the file
   * (`extra` gives the load its path). No movie is playing after one. The next paused status is
   * news.
   */
  logRestart(tool: string, kind: "reset" | "power_cycle" | "reload" | "cartridge_load",
             extra: Record<string, unknown> = {}): void {
    this.forgetMovie();
    this.log.append({ tool, kind, ...extra });
  }

  /**
   * Logs a change to the machine that the environment allowed (guard.ts): the tool, what it was
   * given, and where and when, once bsnes has made it. What runs after it is not the game's own
   * execution from the movie's start, and the record is how the log says so. The next paused
   * status is news.
   */
  async logChange(tool: string, args: Record<string, unknown>): Promise<void> {
    this.log.append({ tool, kind: "change", args, ...(await this.pausedAt()) });
    this.expectStop = true;
  }

  /**
   * Reads memory and logs what was read: the bus, the address bsnes gave, the bytes, and where and
   * when. The answer is bsnes's, with `logged`, the record's seq, when the log holds it. A read
   * bsnes refuses throws, and nothing is logged; so does a read that reaches a register bsnes
   * changes when it reads it (registers.ts), which bsnes is never asked for.
   */
  async read(tool: string, source: string, addr: string, count: number): Promise<any> {
    refuseRegisters(tool, source, addr, count);
    const answer = await this.api("GET", `/memory/${source}?addr=${addr}&count=${count}`);
    const data: number[] = Array.isArray(answer?.data) ? answer.data : [];
    const record = this.log.append({ tool, kind: "read", source, addr: answer?.addr ?? addr, count: data.length,
                                     bytes: hexBytes(data), ...(await this.pausedAt()) });
    return record ? { ...answer, logged: record.seq } : answer;
  }

  /**
   * Dumps memory to a file and logs it: the bus, the address, the count, the file, the SHA-256 of
   * what the file holds, and the bytes themselves when there are no more than a read gives (4096).
   * The hash and the bytes are read back from the file, so they are absent when the file is on
   * another machine. A dump that reaches a register bsnes changes when it reads it is refused as a
   * read is.
   */
  async dump(tool: string, source: string, addr: string, count: number, path: string): Promise<any> {
    refuseRegisters(tool, source, addr, count);
    const answer = await this.api("POST", `/memory/${source}/dump`, { addr, count, path });
    const fields: Record<string, unknown> = { tool, kind: "dump", source, addr: answer?.addr ?? addr, count, path };
    try {
      const held = readFileSync(path);
      fields.sha256 = createHash("sha256").update(held).digest("hex");
      if (held.length <= 4096) fields.bytes = hexBytes([...held]);
    } catch { /* not on this machine */ }
    const record = this.log.append({ ...fields, ...(await this.pausedAt()) });
    return record ? { ...answer, logged: record.seq } : answer;
  }

  /**
   * Single-steps a run of instructions. Before each one it stops if the instruction is outside
   * [lo, hi], is a return, or is a call (unless over_calls, which steps over it); and it stops once
   * `count` instructions have executed, or when a step ends with anything but its own step event.
   * When the gate refuses a step the run ends there with the refusal as the reason, or throws it
   * when nothing was stepped yet.
   * Every instruction it executes is logged as a single step. `next` is the instruction it stopped on.
   */
  async stepRun(tool: string, o: RunOptions): Promise<RunResult> {
    const cpu = o.cpu;
    const own = cpu === "cpu" ? "CPUStep" : "SMPStep";
    const into = cpu === "cpu" ? "/step/into" : "/smp/step/into";
    const over = cpu === "cpu" ? "/step/over" : "/smp/step/over";
    const place = (hex: string) => (cpu === "cpu" ? canonical(parseInt(hex, 16)) : parseInt(hex, 16) & 0xFFFF);
    const lo = o.lo !== undefined ? place(o.lo) : null, hi = o.hi !== undefined ? place(o.hi) : null;
    const lines: string[] = [];
    let steps = 0, stopped = "count";
    for (;;) {
      const b = await this.before(cpu);
      const shown = b.line + (b.comment ? ` ; ${b.comment}` : "");
      const at = place(b.pc);
      const call = isCall(cpu, b.opcode);
      if ((lo !== null && at < lo) || (hi !== null && at > hi)) stopped = "outside";
      else if (isReturn(cpu, b.opcode)) stopped = "return";
      else if (call && !o.over_calls) stopped = "call";
      else if (steps >= o.count) stopped = "count";
      else {
        try { await this.gate?.check(tool, cpu, b.pc); }
        catch (e) {
          if (steps === 0) throw e;
          return { steps, stopped: e instanceof Error ? e.message : String(e), lines, next: shown };
        }
        const answer = await this.api("POST", call ? over : into);
        const fields: Record<string, unknown> = { tool, kind: call ? "step_over" : "step", cpu, event: answer?.breakEvent, pc: b.pc,
                                                  bytes: b.bytes, line: b.line, regs: b.regs, ...this.memOf(cpu, answer, b.pc),
                                                  ...this.after(cpu, answer), via: "run" };
        this.write(cpu, fields);
        lines.push(`${shown} -> ${fields.next}${memText(fields.mem)}`);
        steps += 1;
        if (answer?.breakEvent !== own) { stopped = String(answer?.breakEvent); const n = await this.before(cpu); return { steps, stopped, lines, next: n.line }; }
        continue;
      }
      return { steps, stopped, lines, next: shown };
    }
  }
}
