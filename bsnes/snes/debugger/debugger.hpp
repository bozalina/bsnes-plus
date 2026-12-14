class Debugger {
public:
  enum class BreakEvent : unsigned {
    None,
    BreakpointHit,
    CPUStep,
    SMPStep,
    SA1Step,
    SFXStep,
    SGBStep,
  } break_event;

  enum { SoftBreakCPU = -1,
         SoftBreakSA1 = -2, };
  
  struct Breakpoint {
    unsigned addr = 0;
    unsigned addr_end = 0; //0 = unused
    signed data = -1;  //-1 = unused
    enum class Compare : unsigned { Equal, NotEqual, Less, LessEqual, Greater, GreaterEqual } compare = Compare::Equal;
    
    // compare breakpoint against read/written data using specified value and comparator
    alwaysinline bool operator==(const uint8& data) const;
    alwaysinline bool operator!=(const uint8& data) const;
    
    enum class Mode : unsigned { Exec = 1, Read = 2, Write = 4 };
    unsigned mode = 0;
    
    enum class Source : unsigned {
      CPUBus,
      APURAM,
      DSP,
      VRAM,
      OAM,
      CGRAM,
      SA1Bus,
      SFXBus,
      SGBBus,
    } source = Source::CPUBus;
    unsigned counter = 0;  //number of times breakpoint has been hit since being set
    bool once = false;  //if set, auto-removed the moment it fires (API one-shot breakpoints)
  };
  linear_vector<Breakpoint> breakpoint;
  unsigned breakpoint_hit;
  void breakpoint_test(Breakpoint::Source source, Breakpoint::Mode mode, unsigned addr, uint8 data);

  // breakpoint_test runs on every bus access, and matching only ever compares the low 16 bits of
  // the accessed address against a breakpoint (the bank comes from the breakpoint, then mirrors).
  // So one flag per low word rejects almost every access before the list is walked.
  // Anything that adds, removes or edits a breakpoint must call breakpoint_changed().
  void breakpoint_changed() { breakpoint_filter_valid = false; }
  bool breakpoint_filter_valid = false;
  unsigned breakpoint_filter_count = 0;
  uint8 breakpoint_filter[0x10000];
  void breakpoint_filter_build();
  // true when some breakpoint covers this low word (the list has to be walked)
  bool breakpoint_possible(unsigned addr) {
    if(!breakpoint_filter_valid || breakpoint_filter_count != breakpoint.size()) breakpoint_filter_build();
    return breakpoint_filter[addr & 0xffff];
  }

  bool step_cpu;
  bool step_smp;
  bool step_sa1;
  bool step_sfx;
  bool step_sgb;
  bool bus_access;
  bool break_on_wdm;
  bool break_on_brk;
  bool log_without_break;

  // Log points: S-CPU addresses whose execution is reported and never stops the run. op_step
  // calls log_hit with the address when the program counter equals one, exactly: no mirror is
  // tried, so a log point is set at the bus address the code runs at.
  enum { LogPointLimit = 8 };
  unsigned logpoint[LogPointLimit];
  unsigned logpoint_count;
  nall::function<void (unsigned)> log_hit;

  // While set, a write leaves an address's UsageExec bit as it is, so a usage map taken at
  // the end of a run holds everything that executed during it, RAM code later written over
  // included. Clear, a write clears the bit, as bsnes-plus always has.
  bool usage_sticky_exec;

  // While set, each CPU records which way every conditional branch it executes goes, in its
  // `arms` map: ArmTaken and ArmNotTaken on the branch's own address. Off, nothing is read or
  // written for it.
  bool record_arms;

  enum class StepType : unsigned {
    None, StepToNMI, StepToIRQ, StepToVBlank, StepToHBlank, StepInto, StepOver, StepOut
  } step_type;
  int call_count;
  bool step_over_new;

  enum class MemorySource : unsigned { 
    CPUBus,
    APUBus,
    APURAM,
    DSP,
    VRAM,
    OAM,
    CGRAM,
    CartROM,
    CartRAM,
    SA1Bus,
    SFXBus,
    SGBBus,
    SGBROM,
    SGBRAM,
  };
  uint8 read(MemorySource, unsigned addr);
  void write(MemorySource, unsigned addr, uint8 data);

  Debugger();
};

extern Debugger debugger;
