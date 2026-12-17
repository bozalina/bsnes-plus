// Tests for src/registers.ts: which reads of the S-CPU bus reach a register bsnes changes by reading it.
//
//   node_modules/.bin/tsx --test test/*.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { touched, refusal } from "../src/registers.js";

const names = (source: string, addr: number, count: number) => touched(source, addr, count).map(t => t.register.name);

test("a read of work RAM, ROM or save memory touches no register", () => {
  assert.deepEqual(names("cpu", 0x7E0000, 4096), []);
  assert.deepEqual(names("cpu", 0x7F0000, 0x10000), []);
  assert.deepEqual(names("cpu", 0xC00000, 0x10000), []);
  assert.deepEqual(names("cpu", 0x306000, 699), []);
  assert.deepEqual(names("cpu", 0x001FFF, 1), [], "the low RAM mirror ends below the registers");
  assert.deepEqual(names("cpu", 0x004400, 0x100), [], "above the DMA registers");
});

test("every PPU register and every APU port is refused, and so is WMDATA", () => {
  assert.deepEqual(names("cpu", 0x002100, 1), ["PPU"]);
  assert.deepEqual(names("cpu", 0x00213F, 1), ["PPU"]);
  assert.deepEqual(names("cpu", 0x002140, 1), ["APUIO"]);
  assert.deepEqual(names("cpu", 0x00217F, 1), ["APUIO"]);
  assert.deepEqual(names("cpu", 0x002180, 1), ["WMDATA"]);
});

test("the joypad serial ports and the two flags a read clears are refused", () => {
  assert.deepEqual(names("cpu", 0x004016, 2), ["JOYSER0", "JOYSER1"]);
  assert.deepEqual(names("cpu", 0x004210, 1), ["RDNMI"]);
  assert.deepEqual(names("cpu", 0x004211, 1), ["TIMEUP"]);
});

test("the registers bsnes reads without a side effect are let through", () => {
  assert.deepEqual(names("cpu", 0x002181, 0x7F), [], "WMADD and the unmapped rest of $21xx");
  assert.deepEqual(names("cpu", 0x004000, 0x16), []);
  assert.deepEqual(names("cpu", 0x004018, 0x1F8), [], "unmapped $4018-$41FF");
  assert.deepEqual(names("cpu", 0x004200, 0x10), [], "the write-only $4200-$420F");
  assert.deepEqual(names("cpu", 0x004212, 0x0E), [], "HVBJOY, RDIO, RDDIV, RDMPY, JOY1-4");
  assert.deepEqual(names("cpu", 0x004220, 0x1E0), [], "unmapped $4220-$42FF, the DMA registers, unmapped $4380-$43FF");
});

test("a register is refused in every bank that mirrors it, and in none other", () => {
  for (const bank of [0x00, 0x3F, 0x80, 0xBF]) assert.deepEqual(names("cpu", (bank << 16) | 0x4210, 1), ["RDNMI"], `bank ${bank}`);
  for (const bank of [0x40, 0x7E, 0xC0, 0xFF]) assert.deepEqual(names("cpu", (bank << 16) | 0x4210, 1), [], `bank ${bank}`);
});

test("a read is refused when any byte of it reaches a register, across banks and at the top of the bus", () => {
  assert.deepEqual(names("cpu", 0x00210F, 0x40), ["PPU", "APUIO"]);
  assert.deepEqual(names("cpu", 0x0020F0, 0x10), [], "ends just below the PPU");
  assert.deepEqual(names("cpu", 0x0020F0, 0x11), ["PPU"]);
  assert.deepEqual(names("cpu", 0xFFFFFF, 0x2182), ["PPU", "APUIO", "WMDATA"], "the bus wraps to bank $00: $FFFFFF to $002180");
  assert.deepEqual(names("cpu", 0xFFFFFF, 0x2181), ["PPU", "APUIO"], "to $00217F");
  const all = touched("cpu", 0x000000, 0x1000000);
  assert.equal(all.length, 7 * 128, "seven registers or blocks in each of 128 banks");
});

test("each register touched is named with the span of it the read reaches", () => {
  const [t] = touched("cpu", 0x802130, 4);
  assert.equal(t.register.name, "PPU");
  assert.deepEqual([t.first, t.last], [0x802130, 0x802133]);
});

test("only the S-CPU bus has these registers", () => {
  for (const source of ["apu", "apuram", "dsp", "vram", "oam", "cgram", "cartrom", "cartram"])
    assert.deepEqual(names(source, 0x002100, 0x2200), [], source);
});

test("a refusal says which registers, where, and what reading them does", () => {
  const text = refusal("bsnes_read_memory", "cpu", 0x002138, 3)!;
  assert.match(text, /bsnes_read_memory refused/);
  assert.match(text, /\$002138-\$00213A PPU/);
  assert.match(text, /VMDATA|OAM/);
  assert.equal(refusal("bsnes_read_memory", "cpu", 0x7E0000, 16), null);
});

test("a refusal of a long read names a few places and counts the rest", () => {
  const text = refusal("bsnes_dump_memory", "cpu", 0x000000, 0x1000000)!;
  assert.match(text, /and \d+ more/);
  assert.ok(text.length < 2000);
});
