# bsnes-mcp

MCP server for the bsnes-plus debug API. Exposes CPU registers, memory,
breakpoints, and execution control as Claude Code tools.

## Prerequisites

- bsnes-plus running with the debugger window open
- Node.js 18+

## Setup

```bash
npm install
npm run build
```

## Claude Code configuration

Add to your Claude Code MCP config (`.mcp.json` in the project root or
`~/.config/claude/mcp.json` globally):

```json
{
  "mcpServers": {
    "bsnes": {
      "command": "node",
      "args": ["/absolute/path/to/bsnes-plus/bsnes/mcp/dist/index.js"]
    }
  }
}
```

Or to run without building first:

```json
{
  "mcpServers": {
    "bsnes": {
      "command": "npx",
      "args": ["tsx", "/absolute/path/to/bsnes-plus/bsnes/mcp/src/index.ts"]
    }
  }
}
```

## Tools

| Tool | Description |
|---|---|
| `bsnes_get_status` | Current execution state |
| `bsnes_break` | Pause execution |
| `bsnes_resume` | Resume to next break |
| `bsnes_run` | Exit debug mode |
| `bsnes_step_into` | Step one instruction |
| `bsnes_step_over` | Step over subroutine calls |
| `bsnes_step_out` | Step out of current subroutine |
| `bsnes_step_run` | Single-step a run of instructions in one call, one line each; stops before a call or a return, outside a range, or at a count |
| `bsnes_step_to_vblank` | Run to next VBlank |
| `bsnes_step_to_hblank` | Run to next HBlank |
| `bsnes_step_to_nmi` | Run to next NMI |
| `bsnes_step_to_irq` | Run to next IRQ |
| `bsnes_get_registers` | Read all CPU registers and flags |
| `bsnes_set_registers` | Write registers and/or flags |
| `bsnes_disassemble_current` | Disassemble the current instruction |
| `bsnes_get_usage` | Per-byte execution history |
| `bsnes_usage_clear` | Clear the usage maps and the arm maps; the cached file keeps what the usage maps held. `arms` turns on the record of which way each conditional branch goes |
| `bsnes_usage_save` | Write the usage maps to a file, and with `arms` the arm maps after them |
| `bsnes_movie_status` | How far the movie started last is |
| `bsnes_record_start` | Start an unattended pass: play recordings one after another, and keep each one's usage map, the arms of its conditional branches, its length and a log of chosen addresses |
| `bsnes_record_status` | The state of the pass; can wait for its end |
| `bsnes_record_stop` | End the pass |
| `bsnes_read_memory` | Read from a memory bus |
| `bsnes_write_memory` | Write to a memory bus |
| `bsnes_list_breakpoints` | List all breakpoints |
| `bsnes_add_breakpoint` | Add a breakpoint |
| `bsnes_delete_breakpoint` | Remove a breakpoint by index |
| `bsnes_clear_breakpoints` | Remove all breakpoints |

## Calls that change the machine

The server refuses the calls that put values in the emulated machine that its own code did not
compute: `bsnes_write_memory`, `bsnes_set_registers`, `bsnes_smp_set_registers`, `bsnes_load_state`
and `bsnes_load_state_file`. With `BSNES_ALLOW_MACHINE_CHANGES=1` in its environment it allows them,
and each one it makes is a `change` record of the step log, with what the call was given.
Running, stepping, playing a movie, a reset, a power cycle and loading a cartridge are let through.
`src/guard.ts` holds both lists, and a test fails while a tool is in neither.

## The gate on stepping

`BSNES_STEP_GATE` in the server's environment names a command, run in the server's working directory,
that says how far the stepping is ahead of the writing: the JSON `src/gate.ts` describes. While more
instructions than its limit are stepped in unfinished units other than the one in hand, a single step,
a step run and a step over are refused on both CPUs, and the refusal says how many there are and which
units to write first. A step that starts in the unit in hand is never refused for the count. Without
the variable nothing is refused.

## The step log

With `BSNES_STEP_LOG_DIR` set in the server's environment to a directory, each server run writes a
file of its own there, named for the time the run started (UTC, `YYYYMMDD-HHMMSS.jsonl`). With
`BSNES_STEP_LOG` set instead to a file path, every run appends to that one file. Either way the
server appends a JSON record for every answer that says where a CPU is: each single step, step over, step
out, run to a blank or an interrupt, break, paused status, movie stop and movie end, for the S-CPU
and the SPC700. A record says which kind it was, the instruction the command started on with the
registers before it executed, where that CPU is afterwards, and the movie and the frame within it
when a movie has been played. Every memory read the server answers is a record too: a
`bsnes_read_memory` is a `read`, with the bus, the address, the bytes, where each CPU is paused and
the movie and frame, and a `bsnes_dump_memory` is a `dump`, with its file's SHA-256 and, up to 4096
bytes, the bytes; the answer's `logged` is the record's `seq`. A read or a dump moves no CPU and has
no `cpu` field. A read or dump of the S-CPU bus that reaches a register bsnes changes by reading it
is refused and not logged; `src/registers.ts` lists those registers and why. Only a single step has the kind `step`, and `seq` gives the order of the records in a
file. The fields are listed at the top of `src/steplog.ts`.

Tests: `node_modules/.bin/tsx --test test/*.test.ts`.
