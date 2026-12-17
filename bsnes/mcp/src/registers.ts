// The S-CPU's registers that bsnes changes when the debug API reads them.
//
// GET /memory/cpu reads through SNES::debugger.read, which is bus.read: the register's own read
// handler, run as a read by the game runs it. Unlike bsnes's memory window, the API does not set
// debugger.bus_access around the read, so none of the handlers' Memory::debugger_access() guards
// apply. In the core this fork builds (the compatibility profile: snes/cpu, snes/smp, snes/alt/ppu),
// that leaves these reads with a side effect:
//
//   $2100-$213F  the PPU: every read first runs the PPU up to the S-CPU (cpu.synchronize_ppu), and
//                $2134-$2136 and $2138-$213F set the PPU's open bus; $2137 latches the H/V
//                counters, $2138 advances the OAM address, $2139/$213A the VRAM address and its
//                read buffer, $213B the CGRAM address, $213C/$213D flip their counter's high/low
//                latch, and $213F resets both latches and the latched flag
//   $2140-$217F  the APU ports: every read first runs the SPC700 up to the S-CPU (cpu.synchronize_smp)
//   $2180        WMDATA: advances the WRAM port's address
//   $4016/$4017  JOYSER0/JOYSER1: clock a bit out of the device on that controller port
//   $4210        RDNMI: clears the NMI flag
//   $4211        TIMEUP: clears the IRQ flag
//
// Every other address of $2100-$21FF and $4000-$43FF is read without one: $2181-$2183, $4200-$420F
// and the unmapped addresses give the S-CPU's open bus (its MDR), and HVBJOY, RDIO, RDDIV, RDMPY,
// JOY1-JOY4 and the DMA registers give their value ($43xC-$43xE, unmapped, the open bus). That holds for a cartridge that maps no chip
// of its own there, as Secret of Mana's (ROM, RAM and battery) maps none. The registers are at
// $2000-$7FFF of banks $00-$3F and $80-$BF; the other banks have none.

export interface Register { first: number; last: number; name: string; effect: string }

/** The registers a read changes, by their address within a bank that has registers. */
export const CHANGED_BY_READ: Register[] = [
  { first: 0x2100, last: 0x213F, name: "PPU", effect: "runs the PPU up to the S-CPU; $2137 latches the counters, $2138-$213B advance the OAM, VRAM and CGRAM addresses, $213C/$213D/$213F move the counter latches" },
  { first: 0x2140, last: 0x217F, name: "APUIO", effect: "runs the SPC700 up to the S-CPU" },
  { first: 0x2180, last: 0x2180, name: "WMDATA", effect: "advances the WRAM port's address" },
  { first: 0x4016, last: 0x4016, name: "JOYSER0", effect: "clocks a bit out of the device on port 1" },
  { first: 0x4017, last: 0x4017, name: "JOYSER1", effect: "clocks a bit out of the device on port 2" },
  { first: 0x4210, last: 0x4210, name: "RDNMI", effect: "clears the NMI flag" },
  { first: 0x4211, last: 0x4211, name: "TIMEUP", effect: "clears the IRQ flag" },
];

/** The banks that have registers: $00-$3F and $80-$BF. */
const BANKS = [...Array(0x40).keys()].flatMap(b => [b, b | 0x80]).sort((a, b) => a - b);

export interface Touch { register: Register; first: number; last: number }

/**
 * Each register of CHANGED_BY_READ that a read of `count` bytes from `addr` on `source` reaches,
 * in every bank, with the addresses of it the read reaches. Only the S-CPU bus (`cpu`) has them.
 * bsnes reads addr + i masked to 24 bits, so a read past $FFFFFF goes on at $000000.
 */
export function touched(source: string, addr: number, count: number): Touch[] {
  if (source !== "cpu" || count <= 0) return [];
  const start = addr & 0xFFFFFF, end = start + count - 1;
  const spans: [number, number][] = end > 0xFFFFFF ? [[start, 0xFFFFFF], [0, Math.min(end - 0x1000000, 0xFFFFFF)]] : [[start, end]];
  const out: Touch[] = [];
  for (const [lo, hi] of spans)
    for (const bank of BANKS)
      for (const register of CHANGED_BY_READ) {
        const first = Math.max(lo, (bank << 16) | register.first), last = Math.min(hi, (bank << 16) | register.last);
        if (first <= last) out.push({ register, first, last });
      }
  return out;
}

const hex6 = (n: number) => "$" + n.toString(16).toUpperCase().padStart(6, "0");

/** The refusal of a read that reaches such a register, or null when it reaches none. */
export function refusal(tool: string, source: string, addr: number, count: number): string | null {
  const hits = touched(source, addr, count);
  if (hits.length === 0) return null;
  const shown = hits.slice(0, 4).map(h => `${hex6(h.first)}-${hex6(h.last)} ${h.register.name} (${h.register.effect})`);
  const more = hits.length > shown.length ? `, and ${hits.length - shown.length} more` : "";
  return `${tool} refused: the read reaches registers that bsnes changes when the debug API reads them: ` +
         `${shown.join("; ")}${more}. Read around them; the registers bsnes reads without a side effect are listed in src/registers.ts.`;
}
