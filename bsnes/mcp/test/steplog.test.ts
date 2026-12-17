// Tests for src/steplog.ts: the step log, the records, and the run of single steps.
//
//   node_modules/.bin/tsx --test test/*.test.ts
//
// Nothing here needs bsnes: the debug API is a small made-up machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, isCall, isReturn, StepLog, Recorder, sessionLogPath, manifestPorts, playPorts } from "../src/steplog.js";

// ---- a made-up machine ---------------------------------------------------------------------

// mem: what the instruction reads and writes, as the debug API gives it; memPc: the instruction the
// API says those accesses are of, when it is not this one (a step over a call ends on the callee's
// return, and the accesses are the return's)
type Access = { read?: string; write?: string; value: string };
type Ins = { bytes: number[]; text: string; next: (m: Fake) => number; comment?: string; mem?: Access[]; memPc?: number };

/** One CPU of the fake machine: a program by address, a program counter, a frame count. */
class Fake {
  pc: number;
  x = 0x0600;
  frame = 1000;
  calls: string[] = [];
  breakNext: string | null = null;      // the next step ends with this break event instead
  access: { pc: string; accesses: Access[]; overflow?: boolean } | null = null;     // null: a bsnes that gives none
  smpAccess: { pc: string; accesses: Access[] } | null = null;
  givesAccess = true;
  overflow = false;                      // the next step made more accesses than bsnes keeps
  running = false;                       // bsnes refuses a read while the emulator runs
  memory = new Map<string, number[]>();  // what each bus holds, by bus name, from address 0
  lastEvent = "BreakpointHit";
  constructor(public program: Map<number, Ins>, start: number, public smpProgram = new Map<number, Ins>(), public smpPc = 0x0200) {
    this.pc = start;
  }
  private regs() {
    return { registers: { pc: this.hex(this.pc, 6), a: "0000", x: this.hex(this.x, 4), y: "00FE", s: "01F4", d: "0000", db: "7E", p: "07" },
             flags: { e: false, n: false, v: false, m: false, x: false, d: false, i: true, z: true, c: true } };
  }
  private smpRegs() {
    return { registers: { pc: this.hex(this.smpPc, 4), a: "00", x: "12", y: "00", sp: "FF", p: "4A" },
             flags: { n: false, v: true, p: false, b: false, h: true, i: false, z: true, c: false } };
  }
  bytesOf(source: string, at: number, count: number) {
    const bus = this.memory.get(source) ?? [];
    return Array.from({ length: count }, (_, i) => bus[at + i] ?? 0);
  }
  hex(n: number, w: number) { return n.toString(16).toUpperCase().padStart(w, "0"); }
  private line(at: number) {
    const i = this.program.get(at);
    return `${at.toString(16).padStart(6, "0")} ${i ? i.text : "???"} A:0000 X:${this.x.toString(16).padStart(4, "0")} Y:00fe S:01f4 D:0000 DB:7e .....IZC V: 52 H:329 F:30`;
  }
  private smpLine(at: number) {
    const i = this.smpProgram.get(at);
    return `..${at.toString(16).padStart(4, "0")} ${i ? i.text : "???"} A:00 X:12 Y:00 SP:01ff YA:0000 .V..H.Z.`;
  }
  breakResult(event: string) {
    return { paused: true, breakEvent: event, breakpointHit: 0, opcodeAddr: this.hex(this.pc, 6), disasm: this.line(this.pc),
             cpu: this.regs(), smp: this.smpRegs(), smpOpcodeAddr: this.hex(this.smpPc, 4), smpDisasm: this.smpLine(this.smpPc),
             frame: this.frame,
             ...(this.givesAccess && this.access ? { access: this.access } : {}),
             ...(this.givesAccess && this.smpAccess ? { smpAccess: this.smpAccess } : {}) };
  }
  api = async (method: string, path: string, _body?: unknown): Promise<any> => {
    this.calls.push(`${method} ${path}`);
    const read = path.match(/^\/memory\/(\w+)\?addr=(\w+)&count=(\d+)$/);
    if (method === "GET" && read) {
      if (this.running) throw new Error("bsnes API error 409: The emulator must be paused.");
      const [, source, addr, count] = read, at = parseInt(addr, 16);
      return { source, addr: this.hex(at, 6), count: Number(count), data: this.bytesOf(source, at, Number(count)) };
    }
    const dump = path.match(/^\/memory\/(\w+)\/dump$/);
    if (method === "POST" && dump) {
      if (this.running) throw new Error("bsnes API error 409: The emulator must be paused.");
      const { addr, count, path: file } = _body as { addr: string; count: number; path: string };
      writeFileSync(file, Buffer.from(this.bytesOf(dump[1], parseInt(addr, 16), count)));
      return { source: dump[1], addr: this.hex(parseInt(addr, 16), 6), count, path: file, written: count };
    }
    if (method === "GET" && path === "/status")
      return this.running ? { paused: false, loaded: true, breakEvent: "None", cpu: null } : { ...this.breakResult(this.lastEvent), loaded: true };
    const ins = this.program.get(this.pc);
    const sins = this.smpProgram.get(this.smpPc);
    switch (`${method} ${path}`) {
      case "GET /cpu/disassemble":
        return { addr: this.hex(this.pc, 6), bytes: ins!.bytes, text: this.line(this.pc), ...(ins!.comment ? { comment: ins!.comment } : {}) };
      case "GET /cpu/registers": return this.regs();
      case "GET /smp/disassemble": return { addr: this.hex(this.smpPc, 4), bytes: sins!.bytes, text: this.smpLine(this.smpPc) };
      case "GET /smp/registers": return this.smpRegs();
      case "POST /step/into": case "POST /step/over": case "POST /step/out": case "POST /step/vblank": {
        this.access = { pc: this.hex(ins!.memPc ?? this.pc, 6), accesses: ins!.mem ?? [],
                        ...(this.overflow ? { overflow: true } : {}) };
        this.pc = ins!.next(this); this.frame += 1;
        const event = this.breakNext ?? "CPUStep"; this.breakNext = null;
        this.lastEvent = event;
        return this.breakResult(event);
      }
      case "POST /smp/step/into": case "POST /smp/step/over": {
        this.smpAccess = { pc: this.hex(sins!.memPc ?? this.smpPc, 4), accesses: sins!.mem ?? [] };
        this.smpPc = sins!.next(this);
        return this.breakResult("SMPStep");
      }
    }
    throw new Error(`the fake has no ${method} ${path}`);
  };
}

// A routine at $00:8000 (which is ROM $C0:8000): two plain instructions, a branch, a call, a return.
function machine() {
  const at = (n: number) => () => n;
  const p = new Map<number, Ins>([
    [0x008000, { bytes: [0x78], text: "sei", next: at(0x008001), comment: "reset_entry" }],
    [0x008001, { bytes: [0xA9, 0x01], text: "lda #$01", next: at(0x008003) }],
    [0x008003, { bytes: [0xD0, 0x02], text: "bne $8007     [008007]", next: at(0x008007) }],
    [0x008005, { bytes: [0xEA], text: "nop", next: at(0x008006) }],
    [0x008006, { bytes: [0xEA], text: "nop", next: at(0x008007) }],
    [0x008007, { bytes: [0x20, 0x00, 0x90], text: "jsr $9000     [009000]", next: at(0x009000) }],
    [0x00800A, { bytes: [0xE8], text: "inx", next: at(0x00800B) }],
    [0x00800B, { bytes: [0x60], text: "rts", next: at(0x00F000) }],
    [0x009000, { bytes: [0x60], text: "rts", next: at(0x00800A) }],
    [0x00F000, { bytes: [0xEA], text: "nop", next: at(0x00F001) }],
  ]);
  const s = new Map<number, Ins>([
    [0x0200, { bytes: [0x20], text: "clrp", next: at(0x0201) }],
    [0x0201, { bytes: [0x3F, 0x00, 0x03], text: "call  $0300", next: at(0x0300) }],
    [0x0204, { bytes: [0x6F], text: "ret", next: at(0x0500) }],
    [0x0300, { bytes: [0x6F], text: "ret", next: at(0x0204) }],
  ]);
  return new Fake(p, 0x008000, s, 0x0200);
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "steplog-"));
  const path = join(dir, "build", "steps.jsonl");
  const fake = machine();
  const log = new StepLog(path, () => new Date("2026-12-10T12:00:00Z"));
  const rec = new Recorder(fake.api, log);
  const records = () => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []);
  return { dir, path, fake, log, rec, records };
}

// ---- addresses and opcodes ------------------------------------------------------------------

test("an S-CPU address is canonical as the ROM or the work RAM it reaches", () => {
  assert.equal(canonical(0x008000), 0xC08000);          // the $00-$3F mirror of the upper half
  assert.equal(canonical(0x80FF00), 0xC0FF00);          // and the $80-$BF one
  assert.equal(canonical(0x01E76D), 0xC1E76D);
  assert.equal(canonical(0x400000), 0xC00000);          // $40-$7D mirrors the whole bank
  assert.equal(canonical(0xC12345), 0xC12345);
  assert.equal(canonical(0x7E8000), 0x7E8000);
  assert.equal(canonical(0x7F1234), 0x7F1234);
  assert.equal(canonical(0x000100), 0x7E0100);          // low RAM is $7E's first $2000 bytes
  assert.equal(canonical(0x801FFF), 0x7E1FFF);
  assert.equal(canonical(0x002100), 0x002100);          // a hardware register is itself
});

test("calls and returns are known by opcode on each CPU", () => {
  for (const op of [0x20, 0x22, 0xFC]) assert.ok(isCall("cpu", op));
  for (const op of [0x60, 0x6B, 0x40]) assert.ok(isReturn("cpu", op));
  for (const op of [0x4C, 0x5C, 0x6C, 0x80, 0xD0, 0xEA]) assert.ok(!isCall("cpu", op) && !isReturn("cpu", op));
  for (const op of [0x3F, 0x4F, 0x01, 0xF1]) assert.ok(isCall("smp", op));
  for (const op of [0x6F, 0x7F]) assert.ok(isReturn("smp", op));
  for (const op of [0x5F, 0x2F, 0xD0, 0x00]) assert.ok(!isCall("smp", op) && !isReturn("smp", op));
});

// ---- the log file ---------------------------------------------------------------------------

test("the log is one JSON record a line, numbered in order, in a directory it makes", () => {
  const { log, records } = setup();
  log.append({ kind: "break" });
  log.append({ kind: "step" });
  const r = records();
  assert.deepEqual(r.map(x => x.seq), [1, 2]);
  assert.deepEqual(r.map(x => x.kind), ["break", "step"]);
  assert.equal(r[0].time, "2026-12-10T12:00:00.000Z");
  assert.equal(r[0].session, r[1].session);
});

test("a new server goes on numbering where the file stops", () => {
  const { path, log, records } = setup();
  log.append({ kind: "step" });
  log.append({ kind: "step" });
  const later = new StepLog(path, () => new Date("2026-12-11T09:00:00Z"));
  later.append({ kind: "stop" });
  const r = records();
  assert.deepEqual(r.map(x => x.seq), [1, 2, 3]);
  assert.notEqual(r[2].session, r[0].session);
});

test("a file whose last line is cut short still gives the next number", () => {
  const { path, log } = setup();
  log.append({ kind: "step" });
  writeFileSync(path, readFileSync(path, "utf8") + '{"seq":2,"kind":"st', "utf8");
  new StepLog(path).append({ kind: "stop" });
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 3);                       // the cut line stays, on a line of its own
  assert.equal(JSON.parse(lines[2]).seq, 2);
});

test("in a directory of logs each server run writes a file of its own, named for when it started", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "steplog-")), "data", "steps");
  const read = (name: string) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
  assert.equal(sessionLogPath(dir, new Date("2026-12-10T19:03:58.768Z")), join(dir, "20261210-190358.jsonl"));
  const first = StepLog.inDirectory(dir, () => new Date("2026-12-10T19:03:58.768Z"));
  first.append({ kind: "step" });
  first.append({ kind: "step" });
  const second = StepLog.inDirectory(dir, () => new Date("2026-12-11T09:00:00Z"));
  second.append({ kind: "stop" });
  assert.deepEqual(read("20261210-190358.jsonl").map(x => x.seq), [1, 2]);
  assert.deepEqual(read("20261211-090000.jsonl").map(x => [x.seq, x.session]), [[1, "2026-12-11T09:00:00.000Z"]]);
});

test("a server run that logs nothing leaves no file in the directory", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "steplog-")), "data", "steps");
  StepLog.inDirectory(dir, () => new Date("2026-12-10T19:03:58Z"));
  assert.ok(!existsSync(dir));
});

test("with no path nothing is written and nothing fails", () => {
  const log = new StepLog(undefined);
  assert.equal(log.append({ kind: "step" }), null);
});

// ---- records --------------------------------------------------------------------------------

test("a single step says what executed, the registers before it, and where execution went", async () => {
  const { rec, fake, records } = setup();
  const answer = await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  assert.equal(answer.opcodeAddr, "008001");
  assert.deepEqual(fake.calls, ["GET /cpu/disassemble", "GET /cpu/registers", "POST /step/into"]);
  const [r] = records();
  assert.equal(r.kind, "step");
  assert.equal(r.tool, "bsnes_step_into");
  assert.equal(r.cpu, "cpu");
  assert.equal(r.event, "CPUStep");
  assert.equal(r.pc, "008000");
  assert.equal(r.bytes, "78");
  assert.match(r.line, /^008000 sei /);
  assert.equal(r.regs.x, "0600");
  assert.equal(r.regs.d, "0000");
  assert.equal(r.regs.e, 0);
  assert.equal(r.next, "008001");
  assert.match(r.next_line, /^008001 lda/);
  assert.equal(r.next_regs.pc, "008001");
  assert.equal(r.frame_total, 1001);
  assert.ok(!("movie" in r));
});

test("a single step records what its instruction read and wrote, a byte at a time, as bsnes gave it", async () => {
  const { rec, fake, records } = setup();
  const mem = [{ read: "000012", value: "34" }, { read: "000013", value: "12" }, { write: "7E2000", value: "35" }];
  fake.program.get(0x008000)!.mem = mem;
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  const [first, second] = records();
  assert.deepEqual(first.mem, mem);
  assert.deepEqual(second.mem, []);                     // an instruction that touches no memory
  assert.ok(!("mem_overflow" in first));
});

test("a step whose accesses are another instruction's, as a step over a call's are the return's, records none", async () => {
  const { rec, fake, records } = setup();
  fake.pc = 0x008007;
  fake.program.get(0x008007)!.memPc = 0x009000;
  fake.program.get(0x008007)!.mem = [{ read: "0001F3", value: "09" }];
  await rec.stepped("bsnes_step_over", "step_over", "cpu", "/step/over");
  assert.ok(!("mem" in records()[0]));
});

test("a step over an instruction that is no call records its accesses", async () => {
  const { rec, fake, records } = setup();
  fake.program.get(0x008000)!.mem = [{ write: "000100", value: "40" }];
  await rec.stepped("bsnes_step_over", "step_over", "cpu", "/step/over");
  assert.deepEqual(records()[0].mem, [{ write: "000100", value: "40" }]);
});

test("a bsnes that gives no accesses is logged as before, with no mem", async () => {
  const { rec, fake, records } = setup();
  fake.givesAccess = false;
  fake.program.get(0x008000)!.mem = [{ read: "000012", value: "34" }];
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  assert.ok(!("mem" in records()[0]));
});

test("an instruction that made more accesses than bsnes keeps is marked", async () => {
  const { rec, fake, records } = setup();
  fake.program.get(0x008000)!.mem = [{ read: "000012", value: "34" }];
  fake.overflow = true;
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  assert.equal(records()[0].mem_overflow, true);
});

test("an SPC700 step records the SPC700's accesses, and a run's steps record theirs", async () => {
  const { rec, fake, records } = setup();
  fake.smpProgram.get(0x0200)!.mem = [{ read: "00F4", value: "01" }];
  fake.program.get(0x008001)!.mem = [{ write: "7E0010", value: "01" }];
  await rec.stepped("bsnes_smp_step_into", "step", "smp", "/smp/step/into");
  await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50 });
  const r = records();
  assert.deepEqual(r[0].mem, [{ read: "00F4", value: "01" }]);
  assert.deepEqual(r.slice(1).map(x => x.mem), [[], [{ write: "7E0010", value: "01" }], []]);
});

test("a run's line for a step shows what the step read and wrote", async () => {
  const { rec, fake } = setup();
  fake.program.get(0x008001)!.mem = [{ read: "000012", value: "34" }, { write: "7E0010", value: "01" }];
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 2 });
  assert.match(run.lines[0], / -> 008001$/);
  assert.match(run.lines[1], / -> 008003 \| r 000012=34 w 7E0010=01$/);
});

test("only a single step has the kind step", async () => {
  const { rec, records } = setup();
  await rec.stepped("bsnes_step_over", "step_over", "cpu", "/step/over");
  await rec.stepped("bsnes_step_out", "step_out", "cpu", "/step/out");
  await rec.stepped("bsnes_step_to_vblank", "run_to", "cpu", "/step/vblank", { until: "vblank" });
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  assert.deepEqual(records().map(r => r.kind), ["step_over", "step_out", "run_to", "step"]);
  assert.equal(records()[2].until, "vblank");
  assert.equal(records()[0].pc, "008000");
});

test("an SPC700 step is a record of the other CPU", async () => {
  const { rec, records } = setup();
  await rec.stepped("bsnes_smp_step_into", "step", "smp", "/smp/step/into");
  const [r] = records();
  assert.equal(r.cpu, "smp");
  assert.equal(r.event, "SMPStep");
  assert.equal(r.pc, "0200");
  assert.equal(r.bytes, "20");
  assert.equal(r.next, "0201");
  assert.equal(r.regs.sp, "FF");
});

test("a step a breakpoint cut short keeps its kind and says what ended it", async () => {
  const { rec, fake, records } = setup();
  fake.breakNext = "BreakpointHit";
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  assert.equal(records()[0].kind, "step");
  assert.equal(records()[0].event, "BreakpointHit");
});

test("a movie's stop names the movie and the frame within it; later records keep them", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/forging weapons.bsv", stopped: "breakpoint", startFrame: 400,
                                     breakpoint: { source: "CPUBus", addr: "008000" } });
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  const [stop, step] = records();
  assert.equal(stop.kind, "movie_stop");
  assert.equal(stop.cpu, "cpu");
  assert.equal(stop.next, "008000");
  assert.equal(stop.movie, "/m/forging weapons.bsv");
  assert.equal(stop.frame, 600);
  assert.ok(!("pc" in stop));
  assert.equal(step.movie, "/m/forging weapons.bsv");
  assert.equal(step.frame, 601);
});

test("a record of a movie's run names the ports it was played on", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 400,
                                     port1: "joypad", port2: "multitap" });
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  rec.forgetMovie();
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  const [stop, step, later] = records();
  assert.equal(stop.ports, "joypad+multitap");
  assert.equal(step.ports, "joypad+multitap");
  assert.ok(!("ports" in later), "with no movie playing a record names no run");
});

test("a movie played by a bsnes that does not say its ports is logged without them", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("None"), played: "/m/a.bsv", stopped: "completed", startFrame: 990 });
  assert.ok(!("ports" in records()[0]));
});

test("the ports a recording is played on by default are the manifest's", () => {
  const manifest = "movie\trepro_headers\tport1\tport2\twas\tmissing\n" +
                   "four pads.bsv\t3\tjoypad\tmultitap\t\t\n" +
                   "unknown.bsv\t0\t\t\t\t\n" +
                   "gone.bsv\t1\tjoypad\tnone\t\t1\n";
  assert.deepEqual(manifestPorts(manifest, "/x/Dropbox/four pads.bsv"), { port1: "joypad", port2: "multitap" });
  assert.equal(manifestPorts(manifest, "/x/Dropbox/unknown.bsv"), null);
  assert.equal(manifestPorts(manifest, "/x/Dropbox/not listed.bsv"), null);
  assert.deepEqual(manifestPorts(manifest, "/x/gone.bsv"), { port1: "joypad", port2: "none" });
});

test("a movie plays on the ports the call names, else the manifest's, else a joypad alone", () => {
  const manifest = "movie\trepro_headers\tport1\tport2\twas\tmissing\n" +
                   "four pads.bsv\t3\tjoypad\tmultitap\t\t\n" +
                   "unknown.bsv\t0\t\t\t\t\n";
  const alone = { port1: "joypad", port2: "none" };
  // the call's ports come first, whatever the manifest has
  assert.deepEqual(playPorts("joypad+joypad", manifest, "/x/four pads.bsv"), { port1: "joypad", port2: "joypad" });
  assert.deepEqual(playPorts("joypad+multitap", null, "/x/unknown.bsv"), { port1: "joypad", port2: "multitap" });
  // then the manifest's
  assert.deepEqual(playPorts(undefined, manifest, "/x/four pads.bsv"), { port1: "joypad", port2: "multitap" });
  // a recording with no setup recorded, one with no row and a server with no manifest: never
  // the ports the emulator was left with
  assert.deepEqual(playPorts(undefined, manifest, "/x/unknown.bsv"), alone);
  assert.deepEqual(playPorts(undefined, manifest, "/x/not listed.bsv"), alone);
  assert.deepEqual(playPorts(undefined, null, "/x/four pads.bsv"), alone);
});

test("a movie that ends is a movie_end, and a reset forgets the movie", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("None"), played: "/m/a.bsv", stopped: "completed", startFrame: 990 });
  rec.forgetMovie();
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  const [end, step] = records();
  assert.equal(end.kind, "movie_end");
  assert.equal(end.frame, 10);
  assert.ok(!("movie" in step));
});

test("a stop at an SPC700 breakpoint is the SPC700's record", () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 0,
                                     breakpoint: { source: "APURAM", addr: "0200" } });
  const [r] = records();
  assert.equal(r.cpu, "smp");
  assert.equal(r.next, "0200");
  assert.match(r.next_line, /clrp/);
});

test("a paused status after a run is logged once, and again only after the emulator ran", () => {
  const { rec, fake, records } = setup();
  rec.noteRunning();
  rec.logStatus("bsnes_get_status", { paused: false, loaded: true, breakEvent: "None", cpu: null });
  assert.equal(records().length, 0);
  const paused = { ...fake.breakResult("BreakpointHit"), loaded: true, breakpoint: { source: "CPUBus", addr: "008000" } };
  rec.logStatus("bsnes_get_status", paused);
  rec.logStatus("bsnes_get_status", paused);
  assert.equal(records().length, 1);
  assert.equal(records()[0].kind, "stop");
  assert.equal(records()[0].event, "BreakpointHit");
  assert.equal(records()[0].next, "008000");
  rec.noteRunning();
  rec.logStatus("bsnes_get_status", paused);
  assert.equal(records().length, 2);
});

test("a status that shows the place the last step left is not a second record", async () => {
  const { rec, fake, records } = setup();
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  rec.logStatus("bsnes_get_status", { ...fake.breakResult("CPUStep"), loaded: true });
  assert.equal(records().length, 1);
});

test("a break is the S-CPU's record", () => {
  const { rec, fake, records } = setup();
  rec.logBreak("bsnes_break", fake.breakResult("None"));
  assert.deepEqual(records().map(r => [r.kind, r.cpu, r.next]), [["break", "cpu", "008000"]]);
});

// ---- memory reads ---------------------------------------------------------------------------

test("a memory read is a record of the bus, the address, the bytes, and the movie and frame it was read at", async () => {
  const { rec, fake, records } = setup();
  const bus: number[] = [];
  bus[0x7E0012] = 0x34; bus[0x7E0013] = 0x12;
  fake.memory.set("cpu", bus);
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 400,
                                     port1: "joypad", port2: "multitap" });
  const answer = await rec.read("bsnes_read_memory", "cpu", "7E0012", 3);
  assert.deepEqual(answer.data, [0x34, 0x12, 0x00], "the answer is bsnes's, as before");
  const [, r] = records();
  assert.equal(r.kind, "read");
  assert.equal(r.tool, "bsnes_read_memory");
  assert.equal(r.source, "cpu");
  assert.equal(r.addr, "7E0012");
  assert.equal(r.count, 3);
  assert.equal(r.bytes, "341200");
  assert.equal(r.movie, "/m/a.bsv");
  assert.equal(r.frame, 600);
  assert.equal(r.ports, "joypad+multitap");
  assert.equal(r.frame_total, 1000);
  assert.equal(answer.logged, r.seq, "the answer names the record that holds it");
});

test("a read says where each CPU is paused, and is no CPU's record", async () => {
  const { rec, records } = setup();
  await rec.read("bsnes_read_memory", "apuram", "00F4", 4);
  const [r] = records();
  assert.equal(r.at, "008000");
  assert.equal(r.smp_at, "0200");
  assert.match(r.at_line, /sei/);
  assert.ok(!("cpu" in r) && !("next" in r) && !("pc" in r), "a read moves no CPU, so the walk reads nothing from it");
});

test("a read is not a stop: a status after it that shows the same place is not a second record", async () => {
  const { rec, fake, records } = setup();
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  await rec.read("bsnes_read_memory", "cpu", "7E0000", 1);
  rec.logStatus("bsnes_get_status", { ...fake.breakResult("CPUStep"), loaded: true });
  assert.deepEqual(records().map(r => r.kind), ["step", "read"]);
});

test("a read bsnes refuses is not logged, and the refusal is the answer", async () => {
  const { rec, fake, records } = setup();
  fake.running = true;
  await assert.rejects(rec.read("bsnes_read_memory", "cpu", "7E0000", 1), /409/);
  assert.equal(records().length, 0);
});

test("a read or a dump that reaches a register bsnes changes by reading it is refused before bsnes is asked", async () => {
  const { dir, rec, fake, records } = setup();
  await assert.rejects(rec.read("bsnes_read_memory", "cpu", "004210", 1), /refused.*RDNMI/s);
  await assert.rejects(rec.read("bsnes_read_memory", "cpu", "7E0012", 1).then(() => rec.read("bsnes_read_memory", "cpu", "802139", 2)), /PPU/);
  await assert.rejects(rec.dump("bsnes_dump_memory", "cpu", "000000", 0x10000, join(dir, "bank0.bin")), /refused/);
  assert.deepEqual(fake.calls.filter(c => c.includes("/memory/")), ["GET /memory/cpu?addr=7E0012&count=1"]);
  assert.deepEqual(records().map(r => r.addr), ["7E0012"], "a refused read is not logged");
  await rec.read("bsnes_read_memory", "vram", "002100", 16);
  assert.equal(records().length, 2, "another bus has no such registers");
});

test("a change to the machine that the environment allowed is a record of the tool and what it was given", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 990 });
  await rec.logChange("bsnes_write_memory", { source: "cpu", addr: "7E0012", data: [1, 2] });
  const [, r] = records();
  assert.equal(r.kind, "change");
  assert.equal(r.tool, "bsnes_write_memory");
  assert.deepEqual(r.args, { source: "cpu", addr: "7E0012", data: [1, 2] });
  assert.equal(r.movie, "/m/a.bsv");
  assert.equal(r.frame, 10);
  assert.equal(r.at, "008000");
  assert.ok(!("cpu" in r) && !("next" in r), "it moves no CPU");
});

test("a change is no stop: the next paused status is news", async () => {
  const { rec, fake, records } = setup();
  rec.logStatus("bsnes_get_status", { ...fake.breakResult("BreakpointHit"), loaded: true });
  await rec.logChange("bsnes_set_registers", { registers: { pc: "008005" } });
  rec.logStatus("bsnes_get_status", { ...fake.breakResult("BreakpointHit"), loaded: true });
  assert.deepEqual(records().map(r => r.kind), ["stop", "change", "stop"]);
});

test("a movie started without waiting is a movie_start, which names the movie, its ports and the frame it began on", () => {
  const { rec, records } = setup();
  rec.logMovie("bsnes_play_movie", { played: "/m/a.bsv", playing: true, startFrame: 400, port1: "joypad", port2: "multitap" });
  const [r] = records();
  assert.equal(r.tool, "bsnes_play_movie");
  assert.equal(r.kind, "movie_start");
  assert.equal(r.movie, "/m/a.bsv");
  assert.equal(r.ports, "joypad+multitap");
  assert.equal(r.frame, 0);
  assert.equal(r.frame_total, 400);
  assert.ok(!("cpu" in r) && !("next" in r), "it says where no CPU is");
});

test("a reset and a power cycle are records, and the movie is forgotten", async () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 0 });
  rec.logRestart("bsnes_reset", "reset");
  rec.logRestart("bsnes_power_cycle", "power_cycle");
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  const [, reset, power, step] = records();
  assert.deepEqual([reset.tool, reset.kind], ["bsnes_reset", "reset"]);
  assert.deepEqual([power.tool, power.kind], ["bsnes_power_cycle", "power_cycle"]);
  assert.ok(!("movie" in reset) && !("cpu" in reset));
  assert.ok(!("movie" in step), "no movie is playing after a reset");
});

test("a reload and a cartridge load are restarts too, the load with the file it loaded", () => {
  const { rec, fake, records } = setup();
  rec.logMovie("bsnes_play_movie", { ...fake.breakResult("BreakpointHit"), played: "/m/a.bsv", stopped: "breakpoint", startFrame: 0 });
  rec.logRestart("bsnes_reload", "reload");
  rec.logRestart("bsnes_load_cartridge", "cartridge_load", { path: "/b/som.sfc" });
  const [, reload, load] = records();
  assert.deepEqual([reload.tool, reload.kind], ["bsnes_reload", "reload"]);
  assert.deepEqual([load.tool, load.kind, load.path], ["bsnes_load_cartridge", "cartridge_load", "/b/som.sfc"]);
  assert.ok(!("movie" in load) && !("cpu" in load));
});

test("a read with no log answers as before", async () => {
  const fake = machine();
  const rec = new Recorder(fake.api, new StepLog(undefined));
  const answer = await rec.read("bsnes_read_memory", "cpu", "7E0000", 2);
  assert.deepEqual(answer.data, [0, 0]);
  assert.ok(!("logged" in answer));
});

test("a dump is a record of its file and its hash, and of its bytes when they are no more than a read's", async () => {
  const { dir, rec, fake, records } = setup();
  fake.memory.set("vram", [1, 2, 3, 4]);
  const small = join(dir, "small.bin"), large = join(dir, "large.bin");
  await rec.dump("bsnes_dump_memory", "vram", "0000", 4, small);
  await rec.dump("bsnes_dump_memory", "vram", "0000", 4097, large);
  const [a, b] = records();
  assert.equal(a.kind, "dump");
  assert.equal(a.source, "vram");
  assert.equal(a.addr, "000000");
  assert.equal(a.count, 4);
  assert.equal(a.path, small);
  assert.equal(a.bytes, "01020304");
  assert.equal(a.sha256, "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a");
  assert.equal(b.count, 4097);
  assert.ok(!("bytes" in b), "more than 4096 bytes: the hash alone");
  assert.equal(b.sha256.length, 64);
});

// ---- the run --------------------------------------------------------------------------------

test("a run steps one instruction at a time and stops before a call", async () => {
  const { rec, records } = setup();
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50 });
  assert.equal(run.steps, 3);
  assert.equal(run.stopped, "call");
  assert.equal(run.lines.length, 3);
  assert.match(run.lines[0], /^008000 sei .*; reset_entry -> 008001$/);
  assert.match(run.lines[2], /bne .* -> 008007$/);
  assert.match(run.next, /^008007 jsr/);
  const r = records();
  assert.deepEqual(r.map(x => x.kind), ["step", "step", "step"]);
  assert.deepEqual(r.map(x => x.pc), ["008000", "008001", "008003"]);
  assert.deepEqual(r.map(x => x.next), ["008001", "008003", "008007"]);
  assert.ok(r.every(x => x.via === "run" && x.tool === "bsnes_step_run"));
});

test("a run stops at its count", async () => {
  const { rec, records } = setup();
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 2 });
  assert.equal(run.steps, 2);
  assert.equal(run.stopped, "count");
  assert.match(run.next, /^008003 bne/);
  assert.equal(records().length, 2);
});

test("a run that steps over calls goes on, and the call is a step_over record", async () => {
  const { rec, fake, records } = setup();
  fake.program.get(0x008007)!.next = () => 0x00800A;     // stepped over, the call comes back
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50, over_calls: true });
  assert.equal(run.stopped, "return");
  assert.equal(run.steps, 5);
  assert.deepEqual(records().map(x => x.kind), ["step", "step", "step", "step_over", "step"]);
  assert.match(run.next, /^00800b rts/);
});

test("a run on a return executes nothing", async () => {
  const { rec, fake, records } = setup();
  fake.pc = 0x00800B;
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 5 });
  assert.equal(run.steps, 0);
  assert.equal(run.stopped, "return");
  assert.equal(records().length, 0);
});

test("a run stops at an instruction outside its range, which is compared by canonical address", async () => {
  const { rec, records } = setup();
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50, lo: "C08000", hi: "C08001" });
  assert.equal(run.steps, 2);
  assert.equal(run.stopped, "outside");
  assert.match(run.next, /^008003/);
  assert.equal(records().length, 2);
});

test("a run ends when a step is cut short by anything but its own step", async () => {
  const { rec, fake } = setup();
  fake.breakNext = "BreakpointHit";
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50 });
  assert.equal(run.steps, 1);
  assert.equal(run.stopped, "BreakpointHit");
});

test("a run of the SPC700 stops before its call", async () => {
  const { rec, records } = setup();
  const run = await rec.stepRun("bsnes_step_run", { cpu: "smp", count: 50 });
  assert.equal(run.steps, 1);
  assert.equal(run.stopped, "call");
  assert.deepEqual(records().map(x => [x.cpu, x.kind, x.pc, x.next]), [["smp", "step", "0200", "0201"]]);
});
