// Tests for src/record.ts: the unattended pass that plays recordings and keeps what each ran.
//
//   node_modules/.bin/tsx --test test/*.test.ts
//
// Nothing here needs bsnes: the debug API is a small made-up machine that plays a movie some
// frames further each time it is asked how far the movie is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, readdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pass, outputName } from "../src/record.js";

type MovieSpec = { frames: number; invalid?: boolean; breaksAt?: number; stallsAt?: number; requests?: [number, number[]][] };

/** bsnes, as the pass sees it. */
class Fake {
  calls: string[] = [];
  bodies: unknown[] = [];
  frame = 5000;                     // frames since bsnes started
  start = 0;
  playing: string | null = null;
  paused = true;
  sticky = false;
  arms = false;                     // whether the core records branch arms
  savedArms: boolean[] = [];        // for each save, whether the arm maps were asked for
  usage = "";                       // what the usage maps hold: the movies played since a clear
  log: { frame: number; pc: string; data: number[] }[] = [];
  points = 0;
  sync: unknown = "config";
  ports = { port1: "joypad", port2: "none" };
  portsSet: { port1: string; port2: string }[] = [];
  ranWhileCleared: string[] = [];
  constructor(public movies: Record<string, MovieSpec>, public step = 40) {}

  api = async (method: string, path: string, body?: any): Promise<any> => {
    this.calls.push(`${method} ${path}`);
    this.bodies.push(body);
    switch (`${method} ${path}`) {
      case "DELETE /breakpoints": return { deleted: 0 };
      case "PUT /sync": this.sync = body; return body;
      case "POST /logpoints": this.points += 1; return { added: 1 };
      case "DELETE /logpoints": this.points = 0; this.log = []; return { cleared: true };
      case "DELETE /log": this.log = []; return { cleared: true };
      case "GET /log": return this.log;
      case "POST /break": this.paused = true; return { paused: true };
      case "POST /usage/clear":
        if (!this.paused) this.ranWhileCleared.push("the game ran on after a clear");
        this.usage = ""; this.sticky = body?.sticky ?? this.sticky; this.arms = body?.arms ?? this.arms;
        return { cleared: true };
      case "POST /usage/sticky": this.sticky = body.on; return { sticky: body.on };
      case "POST /usage/arms": this.arms = body.on; return { arms: body.on };
      case "POST /usage/save":
        this.savedArms.push(body.arms === true);
        writeFileSync(body.path, `usage of ${this.usage}`); return { saved: body.path };
      case "POST /movie/play": {
        const spec = this.movies[body.path];
        if (!spec || spec.invalid) throw new Error("bsnes API error 422: Not a valid movie for the loaded cartridge");
        assert.equal(body.wait, false, "the pass never holds a request open for a whole movie");
        this.playing = body.path; this.paused = false; this.start = this.frame; this.usage += body.path;
        return { played: body.path, playing: true, startFrame: this.start };
      }
      case "POST /movie/stop": this.playing = null; this.paused = true; return { playing: false };
      case "GET /movie": {
        if (this.playing && !this.paused) {
          const spec = this.movies[this.playing];
          const before = this.frame - this.start;
          let now = Math.min(before + this.step, spec.frames);
          if (spec.stallsAt !== undefined) now = Math.min(now, spec.stallsAt);
          if (spec.breaksAt !== undefined && now >= spec.breaksAt) { now = spec.breaksAt; this.paused = true; }
          for (const [at, data] of spec.requests ?? [])
            if (at > before && at <= now) this.log.push({ frame: this.start + at, pc: "C30177", data });
          this.frame = this.start + now;
          if (now >= spec.frames) { this.playing = null; this.paused = true; }
        }
        return { playing: this.playing !== null, path: this.playing ?? "", startFrame: this.start, frame: this.frame,
                 frames: this.frame - this.start, paused: this.paused, ...this.ports,
                 // a recording played with a multitap it was not made with has answers on buttons no pad has
                 polls: (this.frame - this.start) * 16, impossible: this.ports.port2 === "multitap" ? 7 : 0,
                 afterEnd: this.ports.port2 === "multitap" ? 3 : 0 };
      }
      case "GET /ports": return { ...this.ports };
      case "PUT /ports": this.ports = { ...this.ports, ...body }; this.portsSet.push({ ...this.ports }); return { ...this.ports };
      case "GET /status": return { paused: this.paused, breakEvent: "BreakpointHit", opcodeAddr: "C01234" };
    }
    throw new Error(`the fake has no ${method} ${path}`);
  };
}

function setup(movies: Record<string, MovieSpec>, options: Partial<{ fast: boolean; redo: boolean; stallMs: number }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const fake = new Fake(movies);
  let clock = 0;
  const pass = new Pass(fake.api, {
    movies: Object.keys(movies), outDir: join(dir, "out"),
    points: [{ addr: "C30177", read: "001E00", count: 4 }], fast: options.fast ?? true, redo: options.redo ?? false,
    stallMs: options.stallMs ?? 30000,
  }, { sleep: async ms => { clock += ms; }, now: () => clock });
  const read = (name: string) => JSON.parse(readFileSync(join(dir, "out", name), "utf8"));
  return { dir, out: join(dir, "out"), fake, pass, read };
}

test("a recording's files are named for it, without its folder or its .bsv", () => {
  assert.equal(outputName("/home/u/Dropbox/game over.bsv"), "game over");
  assert.equal(outputName("/x/!using Gnome magic.bsv"), "!using Gnome magic");
});

test("each recording is played from a cleared map and leaves its map, its requests and its length", async () => {
  const { fake, pass, out, read } = setup({
    "/m/one.bsv": { frames: 100, requests: [[10, [1, 7, 0, 255]], [90, [2, 3, 0, 0]]] },
    "/m/two.bsv": { frames: 250 },
  });
  await pass.run();
  assert.deepEqual(pass.state.failed, []);
  assert.equal(pass.state.done, 2);
  assert.equal(pass.state.running, false);

  // the map of each is its own: cleared before the recording, saved after it, kept gzipped
  assert.equal(gunzipSync(readFileSync(join(out, "one.usage.bin.gz"))).toString(), "usage of /m/one.bsv");
  assert.equal(gunzipSync(readFileSync(join(out, "two.usage.bin.gz"))).toString(), "usage of /m/two.bsv");
  assert.deepEqual(readdirSync(out).filter(n => n.endsWith(".bin")), [], "the raw map is not kept beside its gzip");

  const one = read("one.json");
  assert.equal(one.ok, true);
  assert.equal(one.movie, "one.bsv");
  assert.equal(one.frames, 100);
  assert.deepEqual([one.port1, one.port2], ["joypad", "none"]);
  // how the recording's answers fitted the devices
  assert.deepEqual([one.polls, one.impossible, one.afterEnd], [1600, 0, 0]);
  assert.deepEqual(fake.portsSet, [], "with no setup given the ports are left as they are");
  // a request's frame is counted from the recording's start
  assert.deepEqual(one.requests, [{ frame: 10, pc: "C30177", data: [1, 7, 0, 255] }, { frame: 90, pc: "C30177", data: [2, 3, 0, 0] }]);
  assert.deepEqual(read("two.json").requests, []);
  assert.equal(read("two.json").frames, 250);

  // in order, for one recording: clear with sticky, empty the log, play, then read the log and save
  const first = fake.calls.indexOf("POST /usage/clear");
  assert.deepEqual(fake.calls.slice(first, first + 3), ["POST /usage/clear", "DELETE /log", "POST /movie/play"]);
  assert.deepEqual(fake.bodies[first], { sticky: true, arms: true });
  // and the save asks for the arm maps after the usage maps
  assert.deepEqual(fake.savedArms, [true, true]);
  assert.ok(fake.calls.indexOf("GET /log") < fake.calls.indexOf("POST /usage/save"));
});

test("the pass sets bsnes up once and puts it back when it ends", async () => {
  const { fake, pass, read } = setup({ "/m/one.bsv": { frames: 50 } });
  await pass.run();
  assert.deepEqual(fake.calls.slice(0, 2), ["POST /break", "DELETE /breakpoints"]);    // paused; nothing may stop a recording
  assert.deepEqual(fake.bodies[fake.calls.indexOf("PUT /sync")], { video: false, audio: false });
  assert.deepEqual(fake.sync, {}, "the configuration's sync is restored");
  assert.equal(fake.sticky, false);
  assert.equal(fake.arms, false, "the core stops recording arms when the pass ends");
  assert.equal(fake.points, 0);
  const state = read("pass.json");
  assert.equal(state.running, false);
  assert.equal(state.done, 1);
});

test("with fast off the pass leaves the sync alone", async () => {
  const { fake, pass } = setup({ "/m/one.bsv": { frames: 50 } }, { fast: false });
  await pass.run();
  assert.equal(fake.sync, "config");
  assert.ok(!fake.calls.includes("PUT /sync"));
});

test("a recording that does not start is noted and the pass goes on", async () => {
  const { pass, read, out } = setup({ "/m/bad.bsv": { frames: 10, invalid: true }, "/m/good.bsv": { frames: 60 } });
  await pass.run();
  assert.equal(pass.state.done, 1);
  assert.equal(pass.state.failed.length, 1);
  assert.equal(pass.state.failed[0].movie, "bad.bsv");
  assert.match(pass.state.failed[0].error, /Not a valid movie/);
  assert.equal(read("bad.json").ok, false);
  assert.ok(!existsSync(join(out, "bad.usage.bin.gz")));
  assert.equal(read("good.json").ok, true);
});

test("a recording something stops is a failure: its map would be of part of it", async () => {
  const { fake, pass, read, out } = setup({ "/m/cut.bsv": { frames: 500, breaksAt: 120 }, "/m/next.bsv": { frames: 60 } });
  await pass.run();
  assert.equal(pass.state.failed.length, 1);
  assert.match(pass.state.failed[0].error, /stopped at frame 120/);
  assert.ok(fake.calls.includes("POST /movie/stop"));
  assert.ok(!existsSync(join(out, "cut.usage.bin.gz")));
  assert.equal(read("next.json").ok, true);
});

test("a recording whose frames stop advancing is given up after the stall time", async () => {
  const { pass, read } = setup({ "/m/hung.bsv": { frames: 500, stallsAt: 80 }, "/m/next.bsv": { frames: 60 } }, { stallMs: 2000 });
  await pass.run();
  assert.match(pass.state.failed[0].error, /no frame for 2 s at frame 80/);
  assert.equal(read("next.json").ok, true);
});

test("a recording already played is not played again, so a pass resumes; redo plays it again", async () => {
  const movies = { "/m/one.bsv": { frames: 100 }, "/m/two.bsv": { frames: 100 } };
  const first = setup(movies);
  await first.pass.run();
  // the same folder, a new pass
  const fake = new Fake(movies);
  const again = new Pass(fake.api, { movies: Object.keys(movies), outDir: first.out, points: [], fast: true, redo: false, stallMs: 30000 },
                         { sleep: async () => {}, now: () => 0 });
  await again.run();
  assert.equal(again.state.skipped, 2);
  assert.equal(again.state.done, 0);
  assert.ok(!fake.calls.includes("POST /movie/play"));

  const redo = new Pass(fake.api, { movies: Object.keys(movies), outDir: first.out, points: [], fast: true, redo: true, stallMs: 30000 },
                        { sleep: async () => {}, now: () => 0 });
  await redo.run();
  assert.equal(redo.state.done, 2);
});

test("a failed recording is played again by the next pass", async () => {
  const movies: Record<string, MovieSpec> = { "/m/one.bsv": { frames: 100, invalid: true } };
  const first = setup(movies);
  await first.pass.run();
  movies["/m/one.bsv"].invalid = false;
  const fake = new Fake(movies);
  const again = new Pass(fake.api, { movies: Object.keys(movies), outDir: first.out, points: [], fast: true, redo: false, stallMs: 30000 },
                         { sleep: async () => {}, now: () => 0 });
  await again.run();
  assert.equal(again.state.done, 1);
});

test("several emulators share the recordings: each is played once, from the maps of the one that plays it", async () => {
  const movies: Record<string, MovieSpec> = {};
  for (let i = 0; i < 7; i++) movies[`/m/r${i}.bsv`] = { frames: 100 + 60 * i };
  const fakes = [new Fake(movies), new Fake(movies), new Fake(movies)];
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  let ended = 0;
  const pass = new Pass(fakes.map(f => f.api), { movies: Object.keys(movies), outDir: dir, points: [{ addr: "C30177", read: "001E00", count: 4 }],
                                                 fast: true, redo: false, stallMs: 30000 }, { sleep: async () => {}, now: () => 0 });
  pass.onEnd = () => { ended += 1; };
  await pass.run();
  assert.equal(pass.state.done, 7);
  assert.equal(pass.state.emulators, 3);
  assert.equal(ended, 1);
  const plays = fakes.flatMap(f => f.bodies.filter((b: any) => b?.wait === false).map((b: any) => b.path));
  assert.deepEqual([...plays].sort(), Object.keys(movies), "each recording was played by exactly one emulator");
  assert.ok(fakes.every(f => f.calls.includes("POST /movie/play")), "every emulator took part");
  for (const path of Object.keys(movies)) {
    const name = outputName(path);
    assert.equal(gunzipSync(readFileSync(join(dir, `${name}.usage.bin.gz`))).toString(), `usage of ${path}`);
    assert.equal(JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")).frames, movies[path].frames);
  }
  // every emulator was set up and put back
  for (const f of fakes) { assert.equal(f.points, 0); assert.equal(f.sticky, false); assert.deepEqual(f.sync, {}); }
});

// A reduce command that copies the raw map's text into the reduced file, as a stand-in for a
// real reducer, and notes how many raw maps the folder held while it ran.
function reducer(dir: string, seen: number[], fails: (raw: string) => boolean = () => false) {
  return async (argv: string[]) => {
    assert.deepEqual(argv.slice(0, 2), ["reduce", "--flag"]);
    const [raw, out] = argv.slice(2);
    seen.push(readdirSync(dir).filter(n => n.endsWith(".usage.bin")).length);
    await new Promise(r => setTimeout(r, 2));                 // long enough for another emulator to finish
    if (fails(raw)) throw new Error("the reducer exited with 1");
    writeFileSync(out, `reduced ${readFileSync(raw, "utf8")}`);
  };
}

test("with a reduce command the raw map is reduced as its recording ends and then deleted", async () => {
  const movies = { "/m/one.bsv": { frames: 100 }, "/m/two.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const seen: number[] = [];
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000,
                                    reduce: ["reduce", "--flag", "{raw}", "{out}"] },
                        { sleep: async () => {}, now: () => 0, run: reducer(dir, seen) });
  await pass.run();
  assert.equal(pass.state.done, 2);
  assert.equal(readFileSync(join(dir, "one.ran.tsv"), "utf8"), "reduced usage of /m/one.bsv");
  assert.equal(readFileSync(join(dir, "two.ran.tsv"), "utf8"), "reduced usage of /m/two.bsv");
  assert.deepEqual(readdirSync(dir).filter(n => n.includes(".usage.bin")), [], "no raw map is kept, gzipped or not");
  const one = JSON.parse(readFileSync(join(dir, "one.json"), "utf8"));
  assert.equal(one.ran, "one.ran.tsv");
  assert.equal(one.usage, undefined);
});

test("a reduce command that names {arms} is given the file for the run's arms, and the record names it", async () => {
  const movies = { "/m/one.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const given: string[][] = [];
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000,
                                    reduce: ["reduce", "{raw}", "{out}", "{arms}"] },
                        { sleep: async () => {}, now: () => 0, run: async argv => {
                          given.push(argv);
                          assert.ok(fake.arms, "arms are recorded while the recording plays and until its map is saved");
                          writeFileSync(argv[2], "ran"); writeFileSync(argv[3], "arms");
                        } });
  await pass.run();
  assert.deepEqual(given, [["reduce", join(dir, "one.usage.bin"), join(dir, "one.ran.tsv"), join(dir, "one.arms.tsv")]]);
  const one = JSON.parse(readFileSync(join(dir, "one.json"), "utf8"));
  assert.equal(one.ran, "one.ran.tsv");
  assert.equal(one.arms, "one.arms.tsv");
  assert.equal(fake.arms, false);
});

test("a reduce command that does not name {arms} leaves no arms in the record", async () => {
  const movies = { "/m/one.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000,
                                    reduce: ["reduce", "{raw}", "{out}"] },
                        { sleep: async () => {}, now: () => 0, run: async argv => { writeFileSync(argv[2], "ran"); } });
  await pass.run();
  assert.equal(JSON.parse(readFileSync(join(dir, "one.json"), "utf8")).arms, undefined);
});

test("a recording whose map cannot be reduced fails, and its raw map is still deleted", async () => {
  const movies = { "/m/one.bsv": { frames: 100 }, "/m/two.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000,
                                    reduce: ["reduce", "--flag", "{raw}", "{out}"] },
                        { sleep: async () => {}, now: () => 0, run: reducer(dir, [], raw => raw.includes("one")) });
  await pass.run();
  assert.deepEqual(pass.state.failed.map(f => f.movie), ["one.bsv"]);
  assert.match(pass.state.failed[0].error, /the reducer exited with 1/);
  assert.equal(pass.state.done, 1);
  assert.deepEqual(readdirSync(dir).filter(n => n.includes(".usage.bin")), []);
});

test("several emulators never hold more than one raw map between them", async () => {
  const movies: Record<string, MovieSpec> = {};
  for (let i = 0; i < 9; i++) movies[`/m/r${i}.bsv`] = { frames: 100 };       // all end at the same moment
  const fakes = [new Fake(movies), new Fake(movies), new Fake(movies)];
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const seen: number[] = [];
  const pass = new Pass(fakes.map(f => f.api), { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false,
                                                 stallMs: 30000, reduce: ["reduce", "--flag", "{raw}", "{out}"] },
                        { sleep: async () => {}, now: () => 0, run: reducer(dir, seen) });
  await pass.run();
  assert.equal(pass.state.done, 9);
  assert.deepEqual(seen, Array(9).fill(1), "one raw map on disk each time the reducer ran");
  for (const path of Object.keys(movies))
    assert.equal(readFileSync(join(dir, `${outputName(path)}.ran.tsv`), "utf8"), `reduced usage of ${path}`);
});

test("a pass given ports plays every recording on them and puts each emulator's own back", async () => {
  const movies = { "/m/one.bsv": { frames: 100 }, "/m/two.bsv": { frames: 100 } };
  const fakes = [new Fake(movies), new Fake(movies)];
  fakes[1].ports = { port1: "joypad", port2: "joypad" };            // as this emulator was found
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass(fakes.map(f => f.api), { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false,
                                                 stallMs: 30000, ports: { port1: "joypad", port2: "multitap" } },
                        { sleep: async () => {}, now: () => 0 });
  await pass.run();
  assert.equal(pass.state.done, 2);
  for (const name of ["one", "two"]) {
    const run = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8"));
    assert.deepEqual([run.port1, run.port2, run.impossible], ["joypad", "multitap", 7]);
  }
  assert.deepEqual(fakes[0].portsSet, [{ port1: "joypad", port2: "multitap" }, { port1: "joypad", port2: "none" }]);
  assert.deepEqual(fakes[1].ports, { port1: "joypad", port2: "joypad" });
});

test("an emulator found running is paused before its maps are cleared, so nothing but the recording marks them", async () => {
  const movies = { "/m/one.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  fake.paused = false;                                // a worker just started: the game is running
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000 },
                        { sleep: async () => {}, now: () => 0 });
  await pass.run();
  assert.equal(pass.state.done, 1);
  assert.ok(fake.calls.includes("POST /break"));
  assert.ok(fake.calls.indexOf("POST /break") < fake.calls.indexOf("POST /usage/clear"));
  assert.deepEqual(fake.ranWhileCleared, [], "the emulator never ran between a clear and the recording's start");
});

test("the ports of a pass can be given by a setup.json in the output folder", async () => {
  const movies = { "/m/one.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  writeFileSync(join(dir, "setup.json"), JSON.stringify({ port1: "joypad", port2: "multitap" }));
  const pass = new Pass(fake.api, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000 },
                        { sleep: async () => {}, now: () => 0 });
  await pass.run();
  assert.equal(JSON.parse(readFileSync(join(dir, "one.json"), "utf8")).port2, "multitap");
  assert.deepEqual(fake.ports, { port1: "joypad", port2: "none" });
});

test("an emulator that cannot be reached is out, and the others play everything", async () => {
  const movies = { "/m/a.bsv": { frames: 100 }, "/m/b.bsv": { frames: 100 } };
  const good = new Fake(movies);
  const dead = async () => { throw new Error("Cannot reach bsnes"); };
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass([dead, good.api], { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000 },
                        { sleep: async () => {}, now: () => 0 });
  await pass.run();
  assert.equal(pass.state.done, 2);
  assert.match(pass.state.error ?? "", /Cannot reach bsnes/);
});

test("an emulator that dies in a recording fails that one and takes no more", async () => {
  const movies: Record<string, MovieSpec> = { "/m/a.bsv": { frames: 100 }, "/m/b.bsv": { frames: 100 }, "/m/c.bsv": { frames: 100 } };
  const fake = new Fake(movies);
  let alive = true;
  const dying = async (method: string, path: string, body?: any) => {
    if (path === "/usage/save") alive = false;
    if (!alive) throw new Error("Cannot reach bsnes");
    return fake.api(method, path, body);
  };
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const pass = new Pass(dying as any, { movies: Object.keys(movies), outDir: dir, points: [], fast: true, redo: false, stallMs: 30000 },
                        { sleep: async () => {}, now: () => 0 });
  await pass.run();
  assert.deepEqual(pass.state.failed.map(f => f.movie), ["a.bsv"]);
  assert.equal(pass.state.done, 0);
  assert.ok(!existsSync(join(dir, "b.json")), "the recordings it never took are left for the next pass");
});

test("wait returns when the pass ends, or after its time with the pass still running", async () => {
  const { pass } = setup({ "/m/one.bsv": { frames: 100 } });
  pass.start();
  const state = await pass.wait(60);
  assert.equal(state.running, false);
  assert.equal(state.done, 1);

  // a pass that never ends: real time, a short wait
  const fake = new Fake({ "/m/long.bsv": { frames: 1e9 } }, 1);
  const dir = mkdtempSync(join(tmpdir(), "record-"));
  const long = new Pass(fake.api, { movies: ["/m/long.bsv"], outDir: dir, points: [], fast: true, redo: false, stallMs: 30000 });
  long.start();
  const during = await long.wait(0.05);
  assert.equal(during.running, true);
  assert.deepEqual(during.playing.map(p => p.movie), ["long.bsv"]);
  long.stop();
  const after = await long.wait(5);
  assert.equal(after.running, false);
  assert.equal(after.stopped, true);
  assert.ok(fake.calls.includes("POST /movie/stop"));
});
