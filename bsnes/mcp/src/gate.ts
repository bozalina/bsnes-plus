// The gate on stepping: no single step, step run or step over while too much is stepped and not
// written up.
//
// A walk steps code to write about it, and what a step showed is written best soon after. So the
// project can name a command, in BSNES_STEP_GATE in the server's environment, that says how far the
// stepping is ahead of the writing; the server runs it in its own working directory and reads the
// JSON it prints (Ahead, below). While more instructions than `limit` are stepped in unfinished units
// other than the one in hand, a step is refused, unless it starts in the unit in hand: that unit can
// always be stepped to its end, written, and so end the refusal. The limit and what counts are the
// command's; without the variable nothing is refused.
//
// The command takes seconds, so the gate counts the steps itself between two answers, by `adds`. It
// asks again when an answer is MAX_AGE_MS old, and always before it refuses, so that no step is
// refused on an old count. When the command fails the last answer stands; with none yet, a step is
// refused with the command's reason.
import { execFile } from "node:child_process";
import { canonical, type Cpu } from "./steplog.js";

/** The variable of the server's environment that names the command, its arguments split at spaces. */
export const GATE_VARIABLE = "BSNES_STEP_GATE";
export const MAX_AGE_MS = 10 * 60 * 1000;

/** A range of S-CPU addresses, first and last, in hex. */
type Range = [string, string];

/** What the command prints. */
export interface Ahead {
  limit: number;                                       // a step is refused above this many
  stepped: number;                                     // instructions stepped in the units below
  units: { unit: string; address: string; stepped: number; place: number }[];     // in the order to write them
  hand: { unit: string; at: Range[] } | null;          // the unit in hand, and where a step always passes
  adds: Range[];                                       // where a step on an instruction adds one to `stepped`
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Gate {
  private answer: Ahead | null = null;
  private failed = "";                                 // why the last ask gave no answer
  private askedAt = 0;
  private since = new Set<number>();                   // instructions stepped since the answer that add to it

  constructor(private readonly ask: () => Promise<Ahead>, private readonly now: () => number = Date.now) {}

  private async refresh(): Promise<void> {
    this.askedAt = this.now();
    try {
      this.answer = await this.ask();
      this.since.clear();
      this.failed = "";
    } catch (e) { this.failed = message(e); }
  }

  private within(ranges: Range[], cpu: Cpu, pc: string | undefined): boolean {
    if (cpu !== "cpu" || pc === undefined) return false;
    const at = canonical(parseInt(pc, 16));
    return ranges.some(([lo, hi]) => parseInt(lo, 16) <= at && at <= parseInt(hi, 16));
  }

  private passes(cpu: Cpu, pc: string | undefined): boolean {
    const a = this.answer;
    return a !== null && (a.stepped + this.since.size <= a.limit || (a.hand !== null && this.within(a.hand.at, cpu, pc)));
  }

  /** Throws the refusal of a step of `cpu` from the instruction at pc, when it is refused. */
  async check(tool: string, cpu: Cpu, pc: string | undefined): Promise<void> {
    const asks = !this.answer || this.now() - this.askedAt > MAX_AGE_MS;
    if (asks) await this.refresh();
    if (this.passes(cpu, pc)) return;
    if (!asks) await this.refresh();
    if (this.passes(cpu, pc)) return;
    const a = this.answer;
    if (!a) throw new Error(`${tool} refused: how far the stepping is ahead of the writing cannot be told. ${this.failed}`);
    const order = (a.hand ? `${a.hand.unit}, then ` : "") + a.units.map(u => `${u.unit} (${u.stepped} stepped)`).join(", ");
    throw new Error(
      `${tool} refused: ${a.stepped + this.since.size} in-scope instructions are stepped in unfinished units other than ` +
      `the one in hand, and the limit is ${a.limit}. Write the units that are stepped before stepping more, in this ` +
      `order: ${order}.` + (a.hand ? ` A step that starts in ${a.hand.unit}, the unit in hand, is not refused.` : "") +
      (this.failed ? ` This is the last count there is; a new one failed: ${this.failed}` : ""));
  }

  /** Notes an instruction that was stepped. */
  stepped(cpu: Cpu, pc: string): void {
    if (this.answer && this.within(this.answer.adds, cpu, pc)) this.since.add(canonical(parseInt(pc, 16)));
  }
}

/** The gate the environment asks for, or none. */
export function gateOf(env: Record<string, string | undefined> = process.env): Gate | undefined {
  const argv = (env[GATE_VARIABLE] ?? "").split(" ").filter(Boolean);
  if (argv.length === 0) return undefined;
  return new Gate(() => new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), { maxBuffer: 1 << 24 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(`${argv.join(" ")}: ${(stderr || error.message).trim().slice(-300)}`));
      try { resolve(JSON.parse(stdout)); }
      catch (e) { reject(new Error(`${argv.join(" ")}: ${message(e)}`)); }
    });
  }));
}
