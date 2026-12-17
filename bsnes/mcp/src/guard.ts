// The calls that put values in the emulated machine that its own code did not compute, and the
// switch that allows them.
//
// The walk only observes: what it steps has to be the game's own execution, from a start anyone
// can repeat. So the server refuses, unless BSNES_ALLOW_MACHINE_CHANGES is 1 in its environment:
//
//   bsnes_write_memory        writes bytes to a bus
//   bsnes_set_registers       sets the S-CPU's registers or flags
//   bsnes_smp_set_registers   sets the SPC700's registers or flags
//   bsnes_load_state          replaces the whole machine with a quick-save slot's snapshot
//   bsnes_load_state_file     replaces it with a snapshot from a file
//
// The rest are let through. Running and stepping change memory and registers only as the game's
// own code does. bsnes_play_movie starts from the recording's own state and plays its answers: a
// run of the recordings' index. bsnes_reset and bsnes_power_cycle start the machine as its
// hardware does, and bsnes_reload and bsnes_load_cartridge load a cartridge from its file. The
// unattended pass plays recordings and sets the controller ports and the sync. Breakpoints, the
// trace, the usage maps and the screen dump are the debugger's own state, not the machine's.

/** The tools refused unless ALLOW_VARIABLE is 1. */
export const SETS_MACHINE: ReadonlySet<string> = new Set([
  "bsnes_write_memory",
  "bsnes_set_registers",
  "bsnes_smp_set_registers",
  "bsnes_load_state",
  "bsnes_load_state_file",
]);

/** Every other tool the server registers. A new tool goes in one of the two lists, and a test
 *  fails until it does. */
export const LEAVES_MACHINE: ReadonlySet<string> = new Set([
  "start_bsnes", "bsnes_get_status", "bsnes_break", "bsnes_resume", "bsnes_run",
  "bsnes_step_into", "bsnes_step_over", "bsnes_step_out", "bsnes_step_run",
  "bsnes_step_to_vblank", "bsnes_step_to_hblank", "bsnes_step_to_nmi", "bsnes_step_to_irq",
  "bsnes_reset", "bsnes_reload", "bsnes_power_cycle", "bsnes_load_cartridge",
  "bsnes_play_movie", "bsnes_movie_status",
  "bsnes_usage_clear", "bsnes_usage_save", "bsnes_get_usage",
  "bsnes_record_start", "bsnes_record_status", "bsnes_record_stop",
  "bsnes_get_trace", "bsnes_set_trace",
  "bsnes_get_registers", "bsnes_disassemble_current",
  "bsnes_smp_get_registers", "bsnes_smp_disassemble_current",
  "bsnes_smp_step_into", "bsnes_smp_step_over", "bsnes_smp_step_out",
  "bsnes_read_memory", "bsnes_dump_memory", "bsnes_dump_screen",
  "bsnes_list_breakpoints", "bsnes_add_breakpoint", "bsnes_delete_breakpoint", "bsnes_clear_breakpoints",
]);

/** The variable of the server's environment that allows the refused tools. */
export const ALLOW_VARIABLE = "BSNES_ALLOW_MACHINE_CHANGES";

type Env = Record<string, string | undefined>;

/** True when the environment allows the refused tools: the variable is exactly 1. */
export function changesAllowed(env: Env = process.env): boolean {
  return env[ALLOW_VARIABLE] === "1";
}

/** Throws the refusal of a tool of SETS_MACHINE while the environment does not allow it. */
export function refuseChange(tool: string, env: Env = process.env): void {
  if (!SETS_MACHINE.has(tool) || changesAllowed(env)) return;
  throw new Error(`${tool} refused: it puts values in the emulated machine that the game did not compute, ` +
                  `and the walk only observes. A session that needs it starts the server with ${ALLOW_VARIABLE}=1 ` +
                  `in its environment.`);
}
