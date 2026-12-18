// Tests for src/gate.ts: steps refused while too much is stepped ahead of the unit in hand.
//
//   node_modules/.bin/tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Gate, gateOf, GATE_VARIABLE, MAX_AGE_MS, type Ahead } from "../src/gate.js";
import { Recorder, StepLog } from "../src/steplog.js";

// The unit in hand is at $C08000-$C0800F; the code from $C09000 to $C0903F is another unit's, not stepped.
function ahead(stepped: number, more: Partial<Ahead> = {}): Ahead {
  return { limit: 300, stepped, hand: { unit: "in_hand", at: [["7E0000", "7E1FFF"], ["C08000", "C0800F"]] },
           units: [{ unit: "first_one", address: "C09000", stepped: stepped - 1, place: 2 },
                   { unit: "later_one", address: "C0A000", stepped: 1, place: 40 }],
           adds: [["C09000", "C0903F"]], ...more };
}

/** A gate whose command answers from a list, the last answer again and again; an Error is a failure. */
function gate(...answers: (Ahead | Error)[]) {
  const clock = { now: 0, asked: 0 };
  const g = new Gate(async () => {
    const a = answers[Math.min(clock.asked++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return a;
  }, () => clock.now);
  return { g, clock };
}

test("a step is let through at the limit and refused above it", async () => {
  await gate(ahead(300)).g.check("bsnes_step_into", "cpu", "C09000");
  await assert.rejects(gate(ahead(301)).g.check("bsnes_step_into", "cpu", "C09000"), /bsnes_step_into refused/);
});

test("the refusal says how many, over which limit, and which units to write first, in their order", async () => {
  await assert.rejects(gate(ahead(301)).g.check("bsnes_step_run", "cpu", "C09000"), (e: Error) => {
    assert.match(e.message, /301 in-scope instructions are stepped in unfinished units other than the one in hand/);
    assert.match(e.message, /limit is 300/);
    assert.match(e.message, /in_hand, then first_one \(300 stepped\), later_one \(1 stepped\)/);
    return true;
  });
});

test("a step that starts in the unit in hand is never refused, at any mirror, nor one in a copy in low RAM", async () => {
  const { g } = gate(ahead(5000));
  for (const pc of ["C08000", "00800F", "808004", "0001CD"]) await g.check("bsnes_step_into", "cpu", pc);
  await assert.rejects(g.check("bsnes_step_into", "cpu", "C08010"), /refused/);
});

test("an SPC700 step is refused above the limit, whatever its address", async () => {
  await assert.rejects(gate(ahead(301)).g.check("bsnes_smp_step_into", "smp", "0200"), /refused/);
  await gate(ahead(300)).g.check("bsnes_smp_step_into", "smp", "0200");
});

test("a step from nowhere known is refused above the limit", async () => {
  await assert.rejects(gate(ahead(301)).g.check("bsnes_step_into", "cpu", undefined), /refused/);
});

test("between two asks the gate counts the steps itself: each instruction once, and only those that add", async () => {
  const { g, clock } = gate(ahead(299), ahead(301));
  await g.check("bsnes_step_into", "cpu", "C09000");
  for (const pc of ["C09000", "009000", "C08000", "C0B000"]) g.stepped("cpu", pc);       // one of them adds
  g.stepped("smp", "9000");
  await g.check("bsnes_step_into", "cpu", "C09001");
  assert.equal(clock.asked, 1, "300: no reason to ask");
  g.stepped("cpu", "C09001");
  await assert.rejects(g.check("bsnes_step_into", "cpu", "C09002"), /301 in-scope/);
  assert.equal(clock.asked, 2);
});

test("nothing is refused on an old count: a unit written since lets the step through", async () => {
  const { g, clock } = gate(ahead(301), ahead(40));
  await assert.rejects(g.check("bsnes_step_into", "cpu", "C09000"), /refused/);
  await g.check("bsnes_step_into", "cpu", "C09000");
  await g.check("bsnes_step_into", "cpu", "C09001");
  assert.equal(clock.asked, 2);
});

test("when the unit in hand is written the next one is in hand, and its steps go through", async () => {
  const { g } = gate(ahead(301), ahead(400, { hand: { unit: "first_one", at: [["C09000", "C0903F"]] } }));
  await g.check("bsnes_step_into", "cpu", "C08000");
  await g.check("bsnes_step_into", "cpu", "C09000");
});

test("an old answer is asked for again", async () => {
  const { g, clock } = gate(ahead(10), ahead(301));
  await g.check("bsnes_step_into", "cpu", "C09000");
  clock.now = MAX_AGE_MS + 1;
  await assert.rejects(g.check("bsnes_step_into", "cpu", "C09000"), /refused/);
});

test("with no count yet a step is refused with the reason there is none", async () => {
  await assert.rejects(gate(new Error("run `ninja`")).g.check("bsnes_step_into", "cpu", "C08000"),
                       /bsnes_step_into refused.*run `ninja`/s);
});

test("when a later ask fails the last count stands, and a refusal says so", async () => {
  const { g, clock } = gate(ahead(300), new Error("run `ninja`"));
  await g.check("bsnes_step_into", "cpu", "C09000");
  clock.now = MAX_AGE_MS + 1;
  await g.check("bsnes_step_into", "cpu", "C08000");
  g.stepped("cpu", "C09000");
  await assert.rejects(g.check("bsnes_step_into", "cpu", "C09001"), /301 in-scope.*run `ninja`/s);
  await g.check("bsnes_step_into", "cpu", "C08000");
});

// ---- the recorder asks it --------------------------------------------------------------------

/** A machine of NOPs from $C08FFE on, with a log, and the calls made of it. */
function machine(g: Gate | undefined, start = 0xC08FFE) {
  let pc = start;
  const posts: string[] = [], hex = () => pc.toString(16).toUpperCase().padStart(6, "0");
  const api = async (method: string, path: string): Promise<any> => {
    if (method === "POST") { posts.push(path); pc += 1; }
    if (path.endsWith("/disassemble")) return { addr: hex(), bytes: [0xEA], text: `${hex()} nop` };
    if (path.endsWith("/registers")) return { registers: { pc: hex() }, flags: {} };
    return { paused: true, breakEvent: "CPUStep", opcodeAddr: hex(), frame: 1 };
  };
  const path = join(mkdtempSync(join(tmpdir(), "gate-")), "steps.jsonl");
  const rec = new Recorder(api, new StepLog(path), g);
  return { rec, posts, records: () => readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) };
}

test("a refused step and a refused step over reach bsnes with no step and leave no record", async () => {
  const { rec, posts, records } = machine(gate(ahead(301)).g);
  await assert.rejects(rec.stepped("bsnes_step_into", "step", "cpu", "/step/into"), /refused/);
  await assert.rejects(rec.stepped("bsnes_step_over", "step_over", "cpu", "/step/over"), /refused/);
  await assert.rejects(rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 5 }), /refused/);
  assert.deepEqual(posts, []);
  assert.throws(records, /ENOENT/);
});

test("a step out and a run to a blank are not refused", async () => {
  const { rec, posts } = machine(gate(ahead(301)).g);
  await rec.stepped("bsnes_step_out", "step_out", "cpu", "/step/out");
  await rec.stepped("bsnes_step_to_vblank", "run_to", "cpu", "/step/vblank");
  assert.equal(posts.length, 2);
});

test("a run that goes above the limit ends there, with the lines of what it stepped", async () => {
  const { rec, records } = machine(gate(ahead(299), ahead(301)).g);
  const run = await rec.stepRun("bsnes_step_run", { cpu: "cpu", count: 50 });
  assert.equal(run.steps, 4, "two that do not count, then the 300th and the 301st");
  assert.equal(run.lines.length, 4);
  assert.match(run.stopped, /bsnes_step_run refused: 301/);
  assert.equal(records().length, 4);
});

test("single steps are counted as a run's are", async () => {
  const { rec } = machine(gate(ahead(300), ahead(301)).g, 0xC09000);
  await rec.stepped("bsnes_step_into", "step", "cpu", "/step/into");
  await assert.rejects(rec.stepped("bsnes_step_into", "step", "cpu", "/step/into"), /refused/);
});

// ---- the environment ------------------------------------------------------------------------

test("with no command in the environment there is no gate", () => {
  assert.equal(gateOf({}), undefined);
  assert.equal(gateOf({ [GATE_VARIABLE]: "" }), undefined);
});

test("the environment's command gives the count, and its failure the reason", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "gate-")), "ahead.sh");
  writeFileSync(file, `#!/bin/sh\n[ "$1" = --json ] || { echo "walk: run ninja" >&2; exit 1; }\ncat <<'X'\n${JSON.stringify(ahead(301))}\nX\n`);
  chmodSync(file, 0o755);
  await assert.rejects(gateOf({ [GATE_VARIABLE]: `${file} --json` })!.check("bsnes_step_into", "cpu", "C09000"), /301 in-scope/);
  await assert.rejects(gateOf({ [GATE_VARIABLE]: file })!.check("bsnes_step_into", "cpu", "C09000"), /walk: run ninja/);
});

test("the server's stepping tools all go through a recorder that has the gate", () => {
  const source = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  assert.match(source, /new Recorder\(api, stepLog, gateOf\(\)\)/);
  assert.equal([...source.matchAll(/"\/(?:smp\/)?step\/(?:into|over)"/g)].length, 4);
  assert.equal([...source.matchAll(/recorder\.stepped\("\w+", "step(?:_over)?", "\w+", "\/(?:smp\/)?step\/(?:into|over)"/g)].length, 4);
});
