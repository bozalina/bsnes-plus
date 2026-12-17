// Tests for src/guard.ts: the calls that put values in the emulated machine, refused unless the
// server's environment allows them.
//
//   node_modules/.bin/tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SETS_MACHINE, LEAVES_MACHINE, ALLOW_VARIABLE, changesAllowed, refuseChange } from "../src/guard.js";

const source = readFileSync(join(import.meta.dirname, "..", "src", "index.ts"), "utf8");

/** Each tool index.ts registers, with the text of its registration up to the next one. */
function tools(): Map<string, string> {
  const out = new Map<string, string>();
  const parts = source.split(/\nserver\.tool\(\s*\n/).slice(1);
  for (const part of parts) {
    const name = part.match(/^\s*"([a-z_]+)"/)![1];
    out.set(name, part);
  }
  return out;
}

test("the calls that set memory, registers or a whole machine state are the refused ones", () => {
  assert.deepEqual([...SETS_MACHINE].sort(),
    ["bsnes_load_state", "bsnes_load_state_file", "bsnes_set_registers", "bsnes_smp_set_registers", "bsnes_write_memory"]);
});

test("every tool the server registers is either refused or let through, and none is both", () => {
  const registered = [...tools().keys()];
  assert.ok(registered.length > 40, "the tools were found");
  for (const name of registered)
    assert.ok(SETS_MACHINE.has(name) !== LEAVES_MACHINE.has(name), `${name} is in exactly one list`);
  for (const name of [...SETS_MACHINE, ...LEAVES_MACHINE]) assert.ok(registered.includes(name), `${name} is a tool`);
});

test("each refused tool asks the guard before it calls bsnes", () => {
  for (const [name, text] of tools()) {
    if (!SETS_MACHINE.has(name)) continue;
    const guard = text.indexOf(`refuseChange("${name}")`), call = text.indexOf("api(");
    assert.ok(guard >= 0, `${name} calls refuseChange`);
    assert.ok(call > guard, `${name} asks before it calls bsnes`);
    assert.ok(text.indexOf(`recorder.logChange("${name}"`) > call, `${name} logs the change once bsnes made it`);
  }
});

test("changes are allowed only when the variable is 1", () => {
  assert.equal(ALLOW_VARIABLE, "BSNES_ALLOW_MACHINE_CHANGES");
  assert.equal(changesAllowed({}), false);
  assert.equal(changesAllowed({ BSNES_ALLOW_MACHINE_CHANGES: "" }), false);
  assert.equal(changesAllowed({ BSNES_ALLOW_MACHINE_CHANGES: "0" }), false);
  assert.equal(changesAllowed({ BSNES_ALLOW_MACHINE_CHANGES: "true" }), false);
  assert.equal(changesAllowed({ BSNES_ALLOW_MACHINE_CHANGES: "1" }), true);
});

test("a refused tool throws a refusal that names the tool and the variable; an allowed one does nothing", () => {
  assert.throws(() => refuseChange("bsnes_write_memory", {}), /bsnes_write_memory refused.*BSNES_ALLOW_MACHINE_CHANGES=1/s);
  assert.doesNotThrow(() => refuseChange("bsnes_write_memory", { BSNES_ALLOW_MACHINE_CHANGES: "1" }));
  assert.doesNotThrow(() => refuseChange("bsnes_step_into", {}), "a tool that is not refused passes");
});
