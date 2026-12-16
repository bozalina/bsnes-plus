// NOTE: httplib.h must be included before any bsnes headers that define macros
// interfering with Winsock / POSIX socket headers. Since this file is Unity-
// built from debugger.cpp (all bsnes headers already in scope), we include
// httplib.h here and rely on its own include guards.
#include "httplib.h"
#include "bsnes_api_server.hpp"

#include <QtCore/QCoreApplication>
#include <QtCore/QMetaObject>
#include <sstream>
#include <iomanip>
#include <stdexcept>
#include <vector>
#include <cstdio>
#include <cstring>
#include <cerrno>

// ── Global singleton ─────────────────────────────────────────────────────────
BsnesApiServer* bsnesApiServer = nullptr;

// ── Helpers ──────────────────────────────────────────────────────────────────

static std::string hexStr(uint32_t val, int width) {
    std::ostringstream ss;
    ss << std::uppercase << std::hex << std::setw(width) << std::setfill('0') << val;
    return ss.str();
}

// The devices a controller port can hold, by the names the API gives and takes.
static const char* const deviceNames[] = {
    "none", "joypad", "multitap", "mouse", "superscope", "justifier", "justifiers",
    "sgbcommander", "nttdatakeypad",
};

static std::string deviceName(SNES::Input::Device device) {
    unsigned n = (unsigned)device;
    return n < sizeof(deviceNames) / sizeof(*deviceNames) ? deviceNames[n] : "unknown";
}

// False when the name is no device's.
static bool deviceNamed(const std::string& name, SNES::Input::Device& out) {
    for (unsigned n = 0; n < sizeof(deviceNames) / sizeof(*deviceNames); ++n) {
        if (name == deviceNames[n]) { out = (SNES::Input::Device)n; return true; }
    }
    return false;
}

// The Diz header comment attached to a CPU address in the loaded symbol file's
// [comments] section, or "" if none. Surfaced on disassemble/break/step so a
// function's header is visible the moment the PC lands on its entry — turning a
// pass-through during a trace into a re-encounter with the header's claim.
// Tries the raw address, then its canonical HiROM form: gameplay runs a
// $00-$3F/$80-$BF ROM mirror of the $C0+ banks, while the .sym is keyed
// canonical. Display aid only; must be called on the Qt main thread.
static std::string commentForAddress(uint32_t addr) {
    if (!debugger || !debugger->symbolsCPU) return "";
    addr &= 0xFFFFFF;
    auto lookup = [](uint32_t a) -> std::string {
        Symbol c = debugger->symbolsCPU->getComment(a);
        return c.isComment() ? std::string((const char*)c.name) : std::string();
    };
    std::string s = lookup(addr);
    if (s.empty()) {
        uint8_t  bank = (addr >> 16) & 0xFF;
        uint16_t off  = addr & 0xFFFF;
        if ((bank <= 0x3F || (bank >= 0x80 && bank <= 0xBF)) && off >= 0x8000)
            s = lookup((((bank & 0x3F) | 0xC0) << 16) | off);
    }
    return s;
}

// ── Constructor / destructor ─────────────────────────────────────────────────

BsnesApiServer::BsnesApiServer() = default;

BsnesApiServer::~BsnesApiServer() {
    stop();
}

// ── start / stop ─────────────────────────────────────────────────────────────

void BsnesApiServer::start(int port) {
    _svr.reset(new httplib::Server());
    setupRoutes();

    // Bind on the calling (Qt main) thread, then run only the accept loop on the
    // server thread. The combined listen() binds from inside the spawned thread;
    // on some schedulers (observed under WSL2) that thread failed to bind before
    // startup raced ahead, leaving the debug API silently unreachable because
    // httplib swallows a bind failure. Binding here is deterministic, and the
    // return value surfaces a real bind error instead of being lost.
    if (!_svr->bind_to_port("127.0.0.1", port)) {
        fprintf(stderr, "[bsnes-api] bind_to_port(127.0.0.1:%d) failed: %s\n",
                port, std::strerror(errno));
        fflush(stderr);
        return;
    }
    fprintf(stderr, "[bsnes-api] listening on 127.0.0.1:%d\n", port); fflush(stderr);

    _serverThread = std::thread([this]() {
        _svr->listen_after_bind();
    });
}

void BsnesApiServer::stop() {
    if (_svr) {
        _svr->stop();
    }
    if (_serverThread.joinable()) {
        _serverThread.join();
    }
}

// ── dispatch ─────────────────────────────────────────────────────────────────

void BsnesApiServer::dispatch(std::function<void()> fn, bool blocking) {
    if (blocking) {
        QMetaObject::invokeMethod(
            QCoreApplication::instance(),
            [fn]() { fn(); },
            Qt::BlockingQueuedConnection);
    } else {
        QMetaObject::invokeMethod(
            QCoreApplication::instance(),
            [fn]() { fn(); },
            Qt::QueuedConnection);
    }
}

// ── notifyBreak ───────────────────────────────────────────────────────────────
// Called on the Qt main thread from Debugger::event(), so the emulator is
// paused and it is safe to read registers/memory directly.

void BsnesApiServer::notifyBreak() {
    auto result = buildBreakResult();   // safe: Qt thread, emulator halted

    // One-shot breakpoints: remove the fired breakpoint now that its details
    // are captured in `result`, so it can't re-trap. breakpoint_hit is unsigned,
    // so the soft-break sentinels (SoftBreakCPU/SA1, negative) wrap above size()
    // and are excluded by the bounds check.
    if (SNES::debugger.break_event == SNES::Debugger::BreakEvent::BreakpointHit
        && SNES::debugger.breakpoint_hit < SNES::debugger.breakpoint.size()
        && SNES::debugger.breakpoint[SNES::debugger.breakpoint_hit].once) {
        SNES::debugger.breakpoint.remove(SNES::debugger.breakpoint_hit);
        SNES::debugger.breakpoint_changed();
    }

    {
        std::lock_guard<std::mutex> lock(_breakMutex);
        _breakOccurred = true;
        _lastBreakResult = std::move(result);
    }
    _breakCv.notify_one();
}

// ── logHit ────────────────────────────────────────────────────────────────────
// Called by the S-CPU's debugger, on the Qt main thread, as a log point's address is about
// to execute.

void BsnesApiServer::logHit(unsigned pc) {
    if (_log.size() >= 1000000) return;   // a log point on a hot address must not eat the host
    for (const LogPoint& p : _logPoints) {
        if (p.addr != pc) continue;
        LogEntry e{interface.framesTotal, pc, {}};
        for (unsigned i = 0; i < p.count; ++i)
            e.data.push_back(SNES::debugger.read(SNES::Debugger::MemorySource::CPUBus, p.read + i));
        _log.push_back(std::move(e));
    }
}

// ── doStep ────────────────────────────────────────────────────────────────────
// Triggers a step on the Qt thread, then blocks the HTTP-handler thread until
// the emulator fires the next break event (or timeout).

json BsnesApiServer::doStep(SNES::Debugger::StepType type,
                             bool stepOverNew,
                             std::chrono::seconds timeout,
                             StepTarget target) {
    // Reset the break flag before triggering — avoids a stale notification.
    {
        std::lock_guard<std::mutex> lock(_breakMutex);
        _breakOccurred = false;
    }

    // Dispatch step setup to the Qt main thread (non-blocking — the emulator
    // must be free to run; a blocking dispatch would deadlock).
    // step_cpu / step_smp select which processor the break lands on. Both are
    // set explicitly so the target is deterministic regardless of prior state
    // (a preceding SMP step leaves step_smp set, and vice versa).
    dispatch([type, stepOverNew, target]() {
        SNES::debugger.step_type    = type;
        SNES::debugger.step_cpu     = (target == StepTarget::CPU);
        SNES::debugger.step_smp     = (target == StepTarget::SMP);
        SNES::debugger.call_count   = 0;
        if (stepOverNew) {
            SNES::debugger.step_over_new = true;
        }
        application.debug    = true;
        application.debugrun = true;
    }, /*blocking=*/false);

    // Block until break or timeout.
    std::unique_lock<std::mutex> lock(_breakMutex);
    bool fired = _breakCv.wait_for(lock, timeout,
                                    [this] { return _breakOccurred; });
    if (!fired) {
        lock.unlock();   // release before blocking dispatch to avoid deadlock
        // Timeout — force a break so the emulator doesn't run forever.
        dispatch([]() {
            application.debug    = true;
            application.debugrun = false;
        }, /*blocking=*/true);
        return {{"error", "step timed out"}, {"code", "TIMEOUT"}};
    }
    return _lastBreakResult;
}

// ── getCpuStateJson ───────────────────────────────────────────────────────────
// Must be called from the Qt main thread (emulator paused).

json BsnesApiServer::getCpuStateJson() {
    using R = SNES::CPUDebugger::Register;
    using F = SNES::CPUDebugger;
    auto& cpu = SNES::cpu;

    json regs = {
        {"pc", hexStr(cpu.getRegister(R::RegisterPC), 6)},
        {"a",  hexStr(cpu.getRegister(R::RegisterA),  4)},
        {"x",  hexStr(cpu.getRegister(R::RegisterX),  4)},
        {"y",  hexStr(cpu.getRegister(R::RegisterY),  4)},
        {"s",  hexStr(cpu.getRegister(R::RegisterS),  4)},
        {"d",  hexStr(cpu.getRegister(R::RegisterD),  4)},
        {"db", hexStr(cpu.getRegister(R::RegisterDB), 2)},
        {"p",  hexStr(cpu.getRegister(R::RegisterP),  2)},
    };

    json flags = {
        {"e", cpu.getFlag(F::FlagE)},
        {"n", cpu.getFlag(F::FlagN)},
        {"v", cpu.getFlag(F::FlagV)},
        {"m", cpu.getFlag(F::FlagM)},
        {"x", cpu.getFlag(F::FlagX)},
        {"d", cpu.getFlag(F::FlagD)},
        {"i", cpu.getFlag(F::FlagI)},
        {"z", cpu.getFlag(F::FlagZ)},
        {"c", cpu.getFlag(F::FlagC)},
    };

    return {{"registers", regs}, {"flags", flags}};
}

// ── getSmpStateJson ───────────────────────────────────────────────────────────
// SPC700 (S-SMP) state. Must be called from the Qt main thread (emulator paused).

json BsnesApiServer::getSmpStateJson() {
    using R = SNES::SMPDebugger::Register;
    using F = SNES::SMPDebugger;
    auto& smp = SNES::smp;

    json regs = {
        {"pc", hexStr(smp.getRegister(R::RegisterPC), 4)},
        {"a",  hexStr(smp.getRegister(R::RegisterA),  2)},
        {"x",  hexStr(smp.getRegister(R::RegisterX),  2)},
        {"y",  hexStr(smp.getRegister(R::RegisterY),  2)},
        {"sp", hexStr(smp.getRegister(R::RegisterS),  2)},
        {"p",  hexStr(smp.getRegister(R::RegisterP),  2)},
    };

    json flags = {
        {"n", smp.getFlag(F::FlagN)},
        {"v", smp.getFlag(F::FlagV)},
        {"p", smp.getFlag(F::FlagP)},
        {"b", smp.getFlag(F::FlagB)},
        {"h", smp.getFlag(F::FlagH)},
        {"i", smp.getFlag(F::FlagI)},
        {"z", smp.getFlag(F::FlagZ)},
        {"c", smp.getFlag(F::FlagC)},
    };

    return {{"registers", regs}, {"flags", flags}};
}

// ── accessJson ────────────────────────────────────────────────────────────────
// What the instruction a CPU last executed read and wrote (SNES::Debugger::AccessLog): its
// address, and each access in order as {"read" or "write": the bus address, "value": the byte}.
// Nothing is read to build it: the values are the ones the accesses carried.

static json accessJson(const SNES::Debugger::AccessLog& log, int width) {
    json list = json::array();
    for (unsigned n = 0; n < log.count; n++) {
        const auto& a = log.entry[n];
        list.push_back({{a.write ? "write" : "read", hexStr(a.addr, width)}, {"value", hexStr(a.data, 2)}});
    }
    json out = {{"pc", hexStr(log.pc, width)}, {"accesses", list}};
    if (log.overflow) out["overflow"] = true;
    return out;
}

// ── buildBreakResult ──────────────────────────────────────────────────────────
// Assembles the JSON payload returned by break/step endpoints.
// Must be called from the Qt main thread.

json BsnesApiServer::buildBreakResult() {
    char buf[256];
    SNES::cpu.disassemble_opcode(buf, SNES::cpu.opcode_pc, false);

    std::string breakEvent;
    switch (SNES::debugger.break_event) {
        case SNES::Debugger::BreakEvent::BreakpointHit: breakEvent = "BreakpointHit"; break;
        case SNES::Debugger::BreakEvent::CPUStep:       breakEvent = "CPUStep";       break;
        case SNES::Debugger::BreakEvent::SMPStep:       breakEvent = "SMPStep";       break;
        case SNES::Debugger::BreakEvent::SA1Step:       breakEvent = "SA1Step";       break;
        case SNES::Debugger::BreakEvent::SFXStep:       breakEvent = "SFXStep";       break;
        case SNES::Debugger::BreakEvent::SGBStep:       breakEvent = "SGBStep";       break;
        default:                                         breakEvent = "None";          break;
    }

    char smpBuf[256];
    SNES::smp.disassemble_opcode(smpBuf, SNES::smp.opcode_pc);

    json result = {
        {"paused",        true},
        {"breakEvent",    breakEvent},
        {"breakpointHit", (int)SNES::debugger.breakpoint_hit},
        {"opcodeAddr",    hexStr(SNES::cpu.opcode_pc, 6)},
        {"disasm",        std::string(buf)},
        {"cpu",           getCpuStateJson()},
        {"smp",           getSmpStateJson()},
        {"smpOpcodeAddr", hexStr(SNES::smp.opcode_pc, 4)},
        {"smpDisasm",     std::string(smpBuf)},
        {"frame",         (unsigned long long)interface.framesTotal},
    };
    // What the instruction each CPU last executed read and wrote: after a single step, the
    // stepped instruction's, with its address in `pc`.
    if (SNES::debugger.cpu_access.started) result["access"] = accessJson(SNES::debugger.cpu_access, 6);
    if (SNES::debugger.smp_access.started) result["smpAccess"] = accessJson(SNES::debugger.smp_access, 4);
    // The breakpoint that fired, while it still exists: a one-shot is removed once this is built.
    // Its source says which processor the stop belongs to.
    if (SNES::debugger.break_event == SNES::Debugger::BreakEvent::BreakpointHit
        && SNES::debugger.breakpoint_hit < SNES::debugger.breakpoint.size()) {
        result["breakpoint"] = breakpointToJson((int)SNES::debugger.breakpoint_hit,
            SNES::debugger.breakpoint[SNES::debugger.breakpoint_hit]);
    }
    std::string cmt = commentForAddress(SNES::cpu.opcode_pc);
    if (!cmt.empty()) result["comment"] = cmt;
    return result;
}

// ── parseSource ───────────────────────────────────────────────────────────────

bool BsnesApiServer::parseSource(const std::string& name,
                                  SNES::Debugger::MemorySource& out) {
    using MS = SNES::Debugger::MemorySource;
    if      (name == "cpu")     { out = MS::CPUBus;  return true; }
    else if (name == "apu")     { out = MS::APUBus;  return true; }
    else if (name == "apuram")  { out = MS::APURAM;  return true; }
    else if (name == "dsp")     { out = MS::DSP;     return true; }
    else if (name == "vram")    { out = MS::VRAM;    return true; }
    else if (name == "oam")     { out = MS::OAM;     return true; }
    else if (name == "cgram")   { out = MS::CGRAM;   return true; }
    else if (name == "cartrom") { out = MS::CartROM; return true; }
    else if (name == "cartram") { out = MS::CartRAM; return true; }
    return false;
}

// ── readMemory ────────────────────────────────────────────────────────────────
// Must be called from the Qt main thread.

json BsnesApiServer::readMemory(const std::string& source,
                                 uint32_t addr, int count) {
    SNES::Debugger::MemorySource src;
    parseSource(source, src);

    count = std::min(count, 4096);
    json data = json::array();
    for (int i = 0; i < count; ++i) {
        data.push_back((int)SNES::debugger.read(src, addr + i));
    }
    return {
        {"source", source},
        {"addr",   hexStr(addr, 6)},
        {"count",  count},
        {"data",   data},
    };
}

// ── writeMemory ───────────────────────────────────────────────────────────────
// Must be called from the Qt main thread.

void BsnesApiServer::writeMemory(const std::string& source,
                                  uint32_t addr,
                                  const std::vector<uint8_t>& data) {
    SNES::Debugger::MemorySource src;
    parseSource(source, src);
    for (size_t i = 0; i < data.size(); ++i) {
        SNES::debugger.write(src, addr + i, data[i]);
    }
}

// ── dumpMemoryToFile ──────────────────────────────────────────────────────────
// Writes 'count' bytes from memory bus 'source' starting at 'addr' into the
// file at 'path' as raw binary. No 4096-byte cap — this is the whole point.
// Returns bytes written, -1 on file-open failure, -2 on unknown source.
// Must be called from the Qt main thread.

long BsnesApiServer::dumpMemoryToFile(const std::string& source,
                                       uint32_t addr, uint32_t count,
                                       const std::string& path) {
    SNES::Debugger::MemorySource src;
    if (!parseSource(source, src)) return -2;

    FILE* f = fopen(path.c_str(), "wb");
    if (!f) return -1;

    const uint32_t CHUNK = 8192;
    std::vector<uint8_t> buf;
    buf.reserve(CHUNK);
    uint32_t written = 0;
    while (written < count) {
        uint32_t n = std::min(CHUNK, count - written);
        buf.clear();
        for (uint32_t i = 0; i < n; ++i)
            buf.push_back((uint8_t)SNES::debugger.read(src, addr + written + i));
        fwrite(buf.data(), 1, n, f);
        written += n;
    }
    fclose(f);
    return (long)written;
}

// ── sendJson / sendError ──────────────────────────────────────────────────────

void BsnesApiServer::sendJson(httplib::Response& res,
                               const json& j, int status) {
    res.status = status;
    res.set_content(j.dump(), "application/json");
}

void BsnesApiServer::sendError(httplib::Response& res, int status,
                                const std::string& code,
                                const std::string& message) {
    sendJson(res, {{"error", code}, {"message", message}}, status);
}

// ── requirePaused / requireLoaded ─────────────────────────────────────────────

bool BsnesApiServer::requireLoaded(httplib::Response& res) {
    if (!SNES::cartridge.loaded()) {
        sendError(res, 503, "NO_CARTRIDGE", "No cartridge is loaded.");
        return false;
    }
    return true;
}

bool BsnesApiServer::requirePaused(httplib::Response& res) {
    if (!requireLoaded(res)) return false;
    if (!application.debug || application.debugrun) {
        sendError(res, 409, "NOT_PAUSED",
                  "Emulator is not paused. POST /break first.");
        return false;
    }
    return true;
}

// ── breakpointToJson ──────────────────────────────────────────────────────────

json BsnesApiServer::breakpointToJson(int index,
                                       const SNES::Debugger::Breakpoint& bp) {
    using Mode   = SNES::Debugger::Breakpoint::Mode;
    using Source = SNES::Debugger::Breakpoint::Source;

    json modeArr = json::array();
    if (bp.mode & (unsigned)Mode::Exec)  modeArr.push_back("Exec");
    if (bp.mode & (unsigned)Mode::Read)  modeArr.push_back("Read");
    if (bp.mode & (unsigned)Mode::Write) modeArr.push_back("Write");

    std::string srcStr;
    switch (bp.source) {
        case Source::CPUBus:  srcStr = "CPUBus";  break;
        case Source::APURAM:  srcStr = "APURAM";  break;
        case Source::DSP:     srcStr = "DSP";     break;
        case Source::VRAM:    srcStr = "VRAM";    break;
        case Source::OAM:     srcStr = "OAM";     break;
        case Source::CGRAM:   srcStr = "CGRAM";   break;
        case Source::SA1Bus:  srcStr = "SA1Bus";  break;
        case Source::SFXBus:  srcStr = "SFXBus";  break;
        case Source::SGBBus:  srcStr = "SGBBus";  break;
        default:              srcStr = "Unknown";  break;
    }

    std::string cmpStr;
    switch (bp.compare) {
        case SNES::Debugger::Breakpoint::Compare::Equal:        cmpStr = "Equal";        break;
        case SNES::Debugger::Breakpoint::Compare::NotEqual:     cmpStr = "NotEqual";     break;
        case SNES::Debugger::Breakpoint::Compare::Less:         cmpStr = "Less";         break;
        case SNES::Debugger::Breakpoint::Compare::LessEqual:    cmpStr = "LessEqual";    break;
        case SNES::Debugger::Breakpoint::Compare::Greater:      cmpStr = "Greater";      break;
        case SNES::Debugger::Breakpoint::Compare::GreaterEqual: cmpStr = "GreaterEqual"; break;
    }

    json j = {
        {"index",   index},
        {"addr",    hexStr(bp.addr, 6)},
        {"mode",    modeArr},
        {"source",  srcStr},
        {"compare", cmpStr},
        {"data",    bp.data},
        {"counter", bp.counter},
        {"once",    bp.once},
    };
    if (bp.addr_end > 0)
        j["addrEnd"] = hexStr(bp.addr_end, 6);
    return j;
}

// ── setupRoutes ───────────────────────────────────────────────────────────────

void BsnesApiServer::setupRoutes() {
    // ── GET /status ──────────────────────────────────────────────────────────
    // Does NOT require paused. Safe to call at any time.
    _svr->Get("/status", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([this, &result]() {
            bool paused = application.debug && !application.debugrun;
            std::string evtStr;
            switch (SNES::debugger.break_event) {
                case SNES::Debugger::BreakEvent::BreakpointHit: evtStr = "BreakpointHit"; break;
                case SNES::Debugger::BreakEvent::CPUStep:       evtStr = "CPUStep";       break;
                case SNES::Debugger::BreakEvent::SMPStep:       evtStr = "SMPStep";       break;
                case SNES::Debugger::BreakEvent::SA1Step:       evtStr = "SA1Step";       break;
                case SNES::Debugger::BreakEvent::SFXStep:       evtStr = "SFXStep";       break;
                case SNES::Debugger::BreakEvent::SGBStep:       evtStr = "SGBStep";       break;
                default:                                         evtStr = "None";          break;
            }
            if (paused && SNES::cartridge.loaded()) {
                // Paused: everything a break answer carries, so a stop seen by polling says
                // where both CPUs are, not only the S-CPU's registers.
                result = buildBreakResult();
                result["loaded"] = true;
                // The breakpoint is the one recorded when the break fired: a one-shot is gone
                // by now, and the index would name whichever breakpoint took its place.
                result.erase("breakpoint");
                std::lock_guard<std::mutex> lock(_breakMutex);
                if (result["breakEvent"] == "BreakpointHit"
                    && _lastBreakResult.contains("breakpoint")
                    && _lastBreakResult.value("opcodeAddr", "") == result.value("opcodeAddr", "")
                    && _lastBreakResult.value("smpOpcodeAddr", "") == result.value("smpOpcodeAddr", ""))
                    result["breakpoint"] = _lastBreakResult["breakpoint"];
            } else {
                result = {
                    {"paused",     paused},
                    {"loaded",     (bool)SNES::cartridge.loaded()},
                    {"breakEvent", evtStr},
                    {"cpu",        paused ? getCpuStateJson() : json(nullptr)},
                };
            }
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    // ── POST /break ──────────────────────────────────────────────────────────
    _svr->Post("/break", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([this, &result]() {
            application.debug    = true;
            application.debugrun = false;
            result = buildBreakResult();
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    // ── POST /resume ─────────────────────────────────────────────────────────
    // Non-blocking: the emulator is released to run; we don't wait for a break.
    _svr->Post("/resume", [this](const httplib::Request&, httplib::Response& res) {
        dispatch([]() {
            application.debug    = true;
            application.debugrun = true;
        }, /*blocking=*/false);
        sendJson(res, {{"accepted", true}});
    });

    // ── POST /run ────────────────────────────────────────────────────────────
    // Exits debug mode entirely — emulator runs at full speed.
    _svr->Post("/run", [this](const httplib::Request&, httplib::Response& res) {
        dispatch([]() {
            application.debug    = false;
            application.debugrun = false;
        }, /*blocking=*/false);
        sendJson(res, {{"accepted", true}});
    });

    // ── POST /step/into ──────────────────────────────────────────────────────
    _svr->Post("/step/into", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepInto);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/over ──────────────────────────────────────────────────────
    _svr->Post("/step/over", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepOver,
                             /*stepOverNew=*/true);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/out ───────────────────────────────────────────────────────
    _svr->Post("/step/out", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepOut);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/vblank ────────────────────────────────────────────────────
    _svr->Post("/step/vblank", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepToVBlank,
                             false, std::chrono::seconds(30));
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/hblank ────────────────────────────────────────────────────
    _svr->Post("/step/hblank", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepToHBlank,
                             false, std::chrono::seconds(30));
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/nmi ───────────────────────────────────────────────────────
    _svr->Post("/step/nmi", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepToNMI,
                             false, std::chrono::seconds(30));
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /step/irq ───────────────────────────────────────────────────────
    _svr->Post("/step/irq", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepToIRQ,
                             false, std::chrono::seconds(30));
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /reset ──────────────────────────────────────────────────────────
    _svr->Post("/reset", [this](const httplib::Request&, httplib::Response& res) {
        bool ok = false;
        dispatch([&ok]() {
            if (!SNES::cartridge.loaded() || !application.power) return;
            utility.modifySystemState(Utility::Reset);
            ok = true;
        }, true);
        if (!ok) {
            sendError(res, 409, "NOT_READY",
                      "Reset requires a loaded cartridge with power on.");
            return;
        }
        sendJson(res, {{"accepted", true}});
    });

    // ── POST /reload ─────────────────────────────────────────────────────────
    _svr->Post("/reload", [this](const httplib::Request&, httplib::Response& res) {
        bool ok = false;
        dispatch([&ok]() {
            if (application.currentRom == "") return;
            utility.modifySystemState(Utility::ReloadCartridge);
            ok = true;
        }, true);
        if (!ok) {
            sendError(res, 409, "NO_ROM", "No ROM is currently loaded.");
            return;
        }
        sendJson(res, {{"accepted", true}, {"name", (const char*)cartridge.name}});
    });

    // ── POST /power-cycle ────────────────────────────────────────────────────
    _svr->Post("/power-cycle", [this](const httplib::Request&, httplib::Response& res) {
        bool ok = false;
        dispatch([&ok]() {
            if (!SNES::cartridge.loaded()) return;
            utility.modifySystemState(Utility::PowerCycle);
            ok = true;
        }, true);
        if (!ok) {
            sendError(res, 409, "NO_ROM", "No cartridge is loaded.");
            return;
        }
        sendJson(res, {{"accepted", true}});
    });

    // ── POST /cartridge/load ─────────────────────────────────────────────────
    _svr->Post("/cartridge/load", [this](const httplib::Request& req,
                                         httplib::Response& res) {
        json body;
        try { body = json::parse(req.body); }
        catch (...) {
            sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return;
        }
        if (!body.contains("path") || !body["path"].is_string()) {
            sendError(res, 400, "MISSING_PARAM", "'path' (string) is required."); return;
        }

        std::string path = body["path"].get<std::string>();
        bool ok = false;
        std::string loadedName;

        dispatch([&]() {
            if (cartridge.loadNormal(path.c_str())) {
                ok = true;
                loadedName = (const char*)cartridge.name;
            }
        }, true);

        if (!ok) {
            sendError(res, 422, "LOAD_FAILED",
                      "Failed to load '" + path + "'. File may not exist or is not a valid ROM.");
            return;
        }
        sendJson(res, {{"loaded", true}, {"name", loadedName}, {"path", path}});
    });

    // ── POST /state/load ─────────────────────────────────────────────────────
    _svr->Post("/state/load", [this](const httplib::Request& req,
                                     httplib::Response& res) {
        json body;
        try { body = json::parse(req.body); }
        catch (...) {
            sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return;
        }
        if (!body.contains("slot") || !body["slot"].is_number_integer()) {
            sendError(res, 400, "MISSING_PARAM", "'slot' (integer) is required."); return;
        }
        int slot = body["slot"].get<int>();
        if (slot < 1) {
            sendError(res, 400, "INVALID_SLOT",
                      "'slot' must be >= 1 (matches the -N.bst filename suffix)."); return;
        }

        bool ready = false, ok = false;
        dispatch([&]() {
            if (!SNES::cartridge.loaded() || !application.power) return;
            ready = true;
            // State::load is 0-based; slot N loads <rom>-N.bst (State::name adds slot+1).
            ok = state.load((unsigned)(slot - 1));
        }, true);

        if (!ready) {
            sendError(res, 409, "NOT_READY",
                      "Load state requires a loaded cartridge with power on.");
            return;
        }
        if (!ok) {
            sendError(res, 422, "LOAD_FAILED",
                      "Failed to load state slot " + std::to_string(slot) +
                      " (the -N.bst file may not exist, or save states are unsupported "
                      "for this cartridge).");
            return;
        }
        sendJson(res, {{"loaded", true}, {"slot", slot}});
    });

    // ── POST /state/load-file ────────────────────────────────────────────────
    _svr->Post("/state/load-file", [this](const httplib::Request& req,
                                          httplib::Response& res) {
        json body;
        try { body = json::parse(req.body); }
        catch (...) {
            sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return;
        }
        if (!body.contains("path") || !body["path"].is_string()) {
            sendError(res, 400, "MISSING_PARAM", "'path' (string) is required."); return;
        }
        std::string path = body["path"].get<std::string>();

        bool ready = false, ok = false;
        dispatch([&]() {
            if (!SNES::cartridge.loaded() || !application.power) return;
            ready = true;
            ok = state.loadFromPath(path.c_str());
        }, true);

        if (!ready) {
            sendError(res, 409, "NOT_READY",
                      "Load state requires a loaded cartridge with power on.");
            return;
        }
        if (!ok) {
            sendError(res, 422, "LOAD_FAILED",
                      "Failed to load state from '" + path + "' (file may not exist, "
                      "or is not a valid save state for the loaded cartridge).");
            return;
        }
        sendJson(res, {{"loaded", true}, {"path", path}});
    });

    // ── POST /movie/play ─────────────────────────────────────────────────────
    // Replays a recorded bsnes movie (.bsv) the way the UI's Play Movie does:
    // Movie::play() unserializes the save state embedded at the start of the
    // recording, then the emulator free-runs at full speed while input polling
    // feeds the recording until EOF. Blocks until the movie ends (then pauses so
    // the agent lands on a defined state) or a breakpoint fires (leaves the
    // emulator paused at the break). Playback is always stopped on return.
    _svr->Post("/movie/play", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requireLoaded(res)) return;

        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return; }
        if (!body.contains("path") || !body["path"].is_string()) {
            sendError(res, 400, "MISSING_PARAM", "'path' (string) is required."); return;
        }
        std::string path = body["path"].get<std::string>();

        // Guard: power on + save-state support (movies embed a save state). Mirrors
        // the GUI, which enables the Movies menu only for powered, save-state-capable
        // cartridges.
        bool ready = false, supported = false;
        dispatch([&]() {
            if (!SNES::cartridge.loaded() || !application.power) return;
            ready     = true;
            supported = cartridge.saveStatesSupported();
        }, /*blocking=*/true);
        if (!ready) {
            sendError(res, 409, "NOT_READY",
                      "Movie playback requires a loaded cartridge with power on.");
            return;
        }
        if (!supported) {
            sendError(res, 422, "UNSUPPORTED",
                      "This cartridge does not support save states, so movies cannot be played.");
            return;
        }

        // Readability check up front so "no such file" is distinct from a
        // format/CRC mismatch (Movie::play treats both the same internally).
        FILE* mf = fopen(path.c_str(), "rb");
        if (!mf) {
            sendError(res, 422, "FILE_NOT_FOUND",
                      "Movie file does not exist or is not readable: " + path);
            return;
        }
        fclose(mf);

        // Reset the break flag so a stale notification can't fool the wait loop,
        // then start playback and drop into a normal full-speed run (what the UI does).
        { std::lock_guard<std::mutex> lock(_breakMutex); _breakOccurred = false; }
        bool started = false;
        unsigned long long startFrame = 0;
        dispatch([&]() {
            movie.play(path.c_str());
            started = (movie.state == Movie::Playback);
            startFrame = interface.framesTotal;
            if (started) {
                application.debug    = false;   // leave debugger-pause: free-run the movie
                application.debugrun = false;
                application.pause    = false;
            }
        }, /*blocking=*/true);
        if (!started) {
            sendError(res, 422, "MOVIE_INVALID",
                      "Not a valid movie for the loaded cartridge "
                      "(wrong game, corrupt, or serializer-version mismatch).");
            return;
        }
        dispatch([&]() { _moviePath = path; _movieStartFrame = startFrame; }, /*blocking=*/true);

        // "wait": false returns now and leaves the movie playing. GET /movie says how far it
        // is; it ends as it always does, paused at the end of its last frame. The way to play
        // a long recording with no request held open.
        if (body.contains("wait") && body["wait"].is_boolean() && !body["wait"].get<bool>()) {
            sendJson(res, {{"played", path}, {"playing", true}, {"startFrame", startFrame},
                           {"port1", deviceName(SNES::config().controller_port1)},
                           {"port2", deviceName(SNES::config().controller_port2)}});
            return;
        }

        // Wait for EOF or a breakpoint. A breakpoint during a normal run routes
        // through Debugger::event() -> notifyBreak(), signalling _breakCv; EOF sets
        // movie.state = Inactive, which we poll on the Qt thread. The 20 ms _breakCv
        // wait doubles as the poll interval, so there is no busy loop.
        bool hitBreakpoint = false;
        json breakResult;
        int  waitedMs = 0;
        const int MAX_WAIT_MS = 10 * 60 * 1000;   // runaway guard; movies self-terminate at EOF
        for (;;) {
            {
                std::unique_lock<std::mutex> lock(_breakMutex);
                if (_breakCv.wait_for(lock, std::chrono::milliseconds(20),
                                      [this] { return _breakOccurred; })) {
                    hitBreakpoint = true;
                    breakResult   = _lastBreakResult;
                    break;
                }
            }
            bool playing = true;
            dispatch([&]() { playing = (movie.state == Movie::Playback); }, /*blocking=*/true);
            if (!playing) break;   // reached EOF -> completed

            waitedMs += 20;
            if (waitedMs >= MAX_WAIT_MS) {
                dispatch([]() {
                    movie.stop();
                    application.debug    = true;
                    application.debugrun = false;
                }, /*blocking=*/true);
                sendError(res, 408, "PLAYBACK_TIMEOUT",
                          "Movie did not finish within the time limit.");
                return;
            }
        }

        if (hitBreakpoint) {
            // The run loop already paused at the break. Leave the movie ARMED (do
            // NOT stop it) so a subsequent /resume keeps feeding the recorded input
            // and runs on to the next breakpoint. This lets a single playthrough stop
            // at many breakpoints in sequence -- the natural way to walk a recorded
            // trace, catching each arm in turn. Just make the paused state explicit.
            dispatch([]() {
                application.debug    = true;
                application.debugrun = false;
            }, /*blocking=*/true);
            // The whole break answer (where both CPUs are, the comment, the frame), and with
            // it the frame the movie started on, so a stop can be placed in the movie.
            breakResult["played"]     = path;
            breakResult["stopped"]    = "breakpoint";
            breakResult["startFrame"] = startFrame;
            breakResult["port1"]      = deviceName(SNES::config().controller_port1);
            breakResult["port2"]      = deviceName(SNES::config().controller_port2);
            sendJson(res, breakResult);
            return;
        }

        // EOF: movie already stopped itself. Pause so the agent lands on a defined,
        // inspectable state instead of drifting forward on live input.
        json endResult;
        dispatch([&]() {
            application.debug    = true;
            application.debugrun = false;
            endResult = buildBreakResult();
        }, /*blocking=*/true);
        endResult["played"]     = path;
        endResult["stopped"]    = "completed";
        endResult["startFrame"] = startFrame;
        endResult["port1"]      = deviceName(SNES::config().controller_port1);
        endResult["port2"]      = deviceName(SNES::config().controller_port2);
        sendJson(res, endResult);
    });

    // ── GET /movie, POST /movie/stop ─────────────────────────────────────────
    // Where the movie started last is: whether it still plays, the frames it has played, and
    // whether the emulator is paused. A movie that is playing while the emulator is paused was
    // stopped by something (a breakpoint, a break); one that is neither has ended.
    _svr->Get("/movie", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([&]() {
            result = {
                {"playing",    movie.state == Movie::Playback},
                {"path",       _moviePath},
                {"startFrame", _movieStartFrame},
                {"frame",      (unsigned long long)interface.framesTotal},
                {"frames",     (unsigned long long)(interface.framesTotal - _movieStartFrame)},
                {"paused",     (bool)application.debug},
                {"port1",      deviceName(SNES::config().controller_port1)},
                {"port2",      deviceName(SNES::config().controller_port2)},
                // how the playback fits the devices: see Movie in ui-qt/movie/movie.hpp
                {"polls",          movie.polls},
                {"impossible",     movie.impossible},
                {"afterEnd",       movie.afterEnd},
            };
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    _svr->Post("/movie/stop", [this](const httplib::Request&, httplib::Response& res) {
        dispatch([]() {
            movie.stop();
            application.debug    = true;
            application.debugrun = false;
        }, /*blocking=*/true);
        sendJson(res, {{"playing", false}});
    });

    // ── GET /ports, PUT /ports ───────────────────────────────────────────────
    // The devices connected to the two controller ports, by name. A movie holds only the
    // answers to the core's polls, so it plays as it was recorded only with the devices it
    // was recorded with: set them before playing it. PUT takes port1 and port2, either or
    // both; it changes the core's configuration, which bsnes writes to its file when it
    // exits, so whoever changes a port for a run puts it back.
    _svr->Get("/ports", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([&]() {
            result = {{"port1", deviceName(SNES::config().controller_port1)},
                      {"port2", deviceName(SNES::config().controller_port2)}};
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    _svr->Put("/ports", [this](const httplib::Request& req, httplib::Response& res) {
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        SNES::Input::Device one, two;
        bool setOne = false, setTwo = false;
        if (body.is_object() && body.contains("port1")) {
            if (!body["port1"].is_string() || !deviceNamed(body["port1"].get<std::string>(), one)) {
                sendError(res, 400, "INVALID_PARAM", "'port1' is not a device's name."); return;
            }
            setOne = true;
        }
        if (body.is_object() && body.contains("port2")) {
            if (!body["port2"].is_string() || !deviceNamed(body["port2"].get<std::string>(), two)) {
                sendError(res, 400, "INVALID_PARAM", "'port2' is not a device's name."); return;
            }
            setTwo = true;
        }
        json result;
        dispatch([&]() {
            if (setOne) SNES::config().controller_port1 = one;
            if (setTwo) SNES::config().controller_port2 = two;
            if (setOne || setTwo) {
                SNES::input.port_set_device(0, SNES::config().controller_port1);
                SNES::input.port_set_device(1, SNES::config().controller_port2);
            }
            result = {{"port1", deviceName(SNES::config().controller_port1)},
                      {"port2", deviceName(SNES::config().controller_port2)}};
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    // ── POST /usage/clear, POST /usage/save, POST /usage/sticky ──────────────
    // The usage maps of the S-CPU and the SPC700, for taking what one run executed: clear,
    // run, save. A clear keeps what the maps held for the file bsnes caches beside the ROM, so
    // that file still only gains. "sticky" keeps an address's executed bit through a later
    // write to it, so RAM code that is written over still shows in the saved map. It is a flag of the
    // core and stays as set until it is set again, so whoever turns it on turns it off.
    //
    // "arms" records which way every conditional branch goes, in a map of its own for each
    // CPU, beside the usage maps and cleared with them: bit 0 on a branch's address when it
    // was taken, bit 1 when it was not. On the S-CPU and for the SPC700's eight flag branches
    // the arm is read from the flags as the branch is about to run; the SPC700's BBS, BBC,
    // CBNE and DBNZ from where they went. It is a flag of the core too, and POST /usage/arms
    // sets it alone. A save with "arms" writes the two arm maps after the usage maps.
    _svr->Post("/usage/clear", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requireLoaded(res)) return;
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        dispatch([&]() {
            debugger->clearUsage();
            if (body.is_object() && body.contains("sticky") && body["sticky"].is_boolean())
                SNES::debugger.usage_sticky_exec = body["sticky"].get<bool>();
            if (body.is_object() && body.contains("arms") && body["arms"].is_boolean())
                SNES::debugger.record_arms = body["arms"].get<bool>();
        }, /*blocking=*/true);
        sendJson(res, {{"cleared", true}, {"sticky", (bool)SNES::debugger.usage_sticky_exec},
                       {"arms", (bool)SNES::debugger.record_arms}});
    });

    _svr->Post("/usage/arms", [this](const httplib::Request& req, httplib::Response& res) {
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        if (!body.is_object() || !body.contains("on") || !body["on"].is_boolean()) {
            sendError(res, 400, "MISSING_PARAM", "'on' (boolean) is required."); return;
        }
        bool on = body["on"].get<bool>();
        dispatch([&]() { SNES::debugger.record_arms = on; }, /*blocking=*/true);
        sendJson(res, {{"arms", on}});
    });

    _svr->Post("/usage/sticky", [this](const httplib::Request& req, httplib::Response& res) {
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        if (!body.is_object() || !body.contains("on") || !body["on"].is_boolean()) {
            sendError(res, 400, "MISSING_PARAM", "'on' (boolean) is required."); return;
        }
        bool on = body["on"].get<bool>();
        dispatch([&]() { SNES::debugger.usage_sticky_exec = on; }, /*blocking=*/true);
        sendJson(res, {{"sticky", on}});
    });

    // Writes the two maps as the cached file has them: 16 MB of S-CPU bus, 64 KB of SPC700.
    _svr->Post("/usage/save", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requireLoaded(res)) return;
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        if (!body.is_object() || !body.contains("path") || !body["path"].is_string()) {
            sendError(res, 400, "MISSING_PARAM", "'path' (string) is required."); return;
        }
        std::string path = body["path"].get<std::string>();
        // with "arms", the S-CPU's and the SPC700's arm maps follow, the same two sizes again
        bool arms = body.contains("arms") && body["arms"].is_boolean() && body["arms"].get<bool>();
        bool written = false;
        dispatch([&]() {
            FILE* f = fopen(path.c_str(), "wb");
            if (!f) return;
            written = fwrite(SNES::cpu.usage, 1, 1 << 24, f) == (1 << 24)
                   && fwrite(SNES::smp.usage, 1, 1 << 16, f) == (1 << 16);
            if (arms) written = written && fwrite(SNES::cpu.arms, 1, 1 << 24, f) == (1 << 24)
                                        && fwrite(SNES::smp.arms, 1, 1 << 16, f) == (1 << 16);
            written = (fclose(f) == 0) && written;
        }, /*blocking=*/true);
        if (!written) {
            sendError(res, 422, "WRITE_FAILED", "Could not write the usage maps to " + path); return;
        }
        sendJson(res, {{"saved", path}, {"arms", arms}, {"bytes", ((1 << 24) + (1 << 16)) * (arms ? 2 : 1)}});
    });

    // ── /logpoints, /log ─────────────────────────────────────────────────────
    // A log point is an S-CPU address and a stretch of the S-CPU bus to read when the address
    // executes. Each time it does, the log gains the frame, the address and the bytes read,
    // and the run goes on. The address is compared exactly, with no mirrors.
    _svr->Post("/logpoints", [this](const httplib::Request& req, httplib::Response& res) {
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        unsigned addr = 0, read = 0, count = 0;
        try {
            addr  = (unsigned)std::stoul(body.at("addr").get<std::string>(), nullptr, 16);
            read  = (unsigned)std::stoul(body.at("read").get<std::string>(), nullptr, 16);
            count = body.value("count", 1u);
        } catch (...) {
            sendError(res, 400, "INVALID_BODY",
                      "Expected {addr: hex string, read: hex string, count: 1..16}."); return;
        }
        if (count < 1 || count > 16) {
            sendError(res, 400, "INVALID_PARAM", "'count' is 1 to 16."); return;
        }
        bool added = false;
        dispatch([&]() {
            if (_logPoints.size() >= SNES::Debugger::LogPointLimit) return;
            _logPoints.push_back({addr & 0xFFFFFF, read & 0xFFFFFF, count});
            SNES::debugger.logpoint[SNES::debugger.logpoint_count++] = addr & 0xFFFFFF;
            SNES::debugger.log_hit = { &BsnesApiServer::logHit, this };
            added = true;
        }, /*blocking=*/true);
        if (!added) { sendError(res, 409, "FULL", "No more than 8 log points."); return; }
        sendJson(res, {{"added", 1}});
    });

    _svr->Delete("/logpoints", [this](const httplib::Request&, httplib::Response& res) {
        dispatch([&]() {
            SNES::debugger.logpoint_count = 0;
            _logPoints.clear();
            _log.clear();
        }, /*blocking=*/true);
        sendJson(res, {{"cleared", true}});
    });

    _svr->Get("/log", [this](const httplib::Request&, httplib::Response& res) {
        json result = json::array();
        dispatch([&]() {
            for (const LogEntry& e : _log)
                result.push_back({{"frame", e.frame}, {"pc", hexStr(e.pc, 6)}, {"data", e.data}});
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    _svr->Delete("/log", [this](const httplib::Request&, httplib::Response& res) {
        dispatch([&]() { _log.clear(); }, /*blocking=*/true);
        sendJson(res, {{"cleared", true}});
    });

    // ── PUT /sync ────────────────────────────────────────────────────────────
    // Whether the run waits for the video and the audio drivers. With both off it runs as
    // fast as the host allows, which is what an unattended pass over recordings wants. A
    // field left out takes the configuration's value, so an empty body restores it. Nothing
    // here changes the configuration bsnes writes when it exits.
    _svr->Put("/sync", [this](const httplib::Request& req, httplib::Response& res) {
        json body = json::parse(req.body, nullptr, /*allow_exceptions=*/false);
        bool video = false, audio = false;
        dispatch([&]() {
            video = config().video.synchronize;
            audio = config().audio.synchronize;
            if (body.is_object() && body.contains("video") && body["video"].is_boolean())
                video = body["video"].get<bool>();
            if (body.is_object() && body.contains("audio") && body["audio"].is_boolean())
                audio = body["audio"].get<bool>();
            utility.updateAvSync(video, audio);
        }, /*blocking=*/true);
        sendJson(res, {{"video", video}, {"audio", audio}});
    });

    // ── GET /trace, POST /trace ──────────────────────────────────────────────
    // The debugger's CPU "Trace" checkbox and "Enable trace mask" toolbar button.
    // Toggled through the widgets themselves, so the UI
    // shows the real state and the tracer is reached by the same signals a click sends.
    // Must run on the Qt main thread.
    static auto traceStateJson = []() -> json {
        DebuggerView* cpu = debugger->debugCPU;
        return {
            {"enabled",         cpu->traceProcessor->isChecked()},
            {"mask",            debugger->traceMask->defaultAction()->isChecked()},
            {"listening",       tracer->isTraceServerListening()},
            {"clientConnected", tracer->isTraceClientConnected()},
        };
    };

    _svr->Get("/trace", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([&]() { result = traceStateJson(); }, /*blocking=*/true);
        sendJson(res, result);
    });

    // Turning Trace on starts listening on port 27015 and returns at once; the trace
    // client (Diz's live capture) connects afterwards. Turning it off first sends
    // everything still queued to the client, then closes the socket, so the client
    // reads the whole trace followed by EOF. The call blocks until that drain is done.
    _svr->Post("/trace", [this](const httplib::Request& req, httplib::Response& res) {
        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return; }

        for (const char* key : {"enabled", "mask"}) {
            if (body.contains(key) && !body[key].is_boolean()) {
                sendError(res, 400, "INVALID_PARAM",
                          std::string("'") + key + "' must be a boolean."); return;
            }
        }
        if (!body.contains("enabled") && !body.contains("mask")) {
            sendError(res, 400, "MISSING_PARAM",
                      "Provide at least one of 'enabled', 'mask'."); return;
        }
        // The tracer only listens while a cartridge is loaded.
        if (body.value("enabled", false) && !requireLoaded(res)) return;

        json result;
        dispatch([&]() {
            // Mask first, so it applies from the first traced instruction.
            if (body.contains("mask"))
                debugger->traceMask->defaultAction()->setChecked(body["mask"].get<bool>());
            if (body.contains("enabled"))
                debugger->debugCPU->traceProcessor->setChecked(body["enabled"].get<bool>());
            result = traceStateJson();
        }, /*blocking=*/true);
        sendJson(res, result);
    });

    // ── GET /cpu/registers ───────────────────────────────────────────────────
    _svr->Get("/cpu/registers", [this](const httplib::Request&, httplib::Response& res) {
        if (!requirePaused(res)) return;
        json result;
        dispatch([this, &result]() {
            result = getCpuStateJson();
        }, true);
        sendJson(res, result);
    });

    // ── PUT /cpu/registers ───────────────────────────────────────────────────
    _svr->Put("/cpu/registers", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_JSON", "Body is not valid JSON."); return; }

        json result;
        dispatch([this, &body, &result]() {
            using R = SNES::CPUDebugger::Register;
            using F = SNES::CPUDebugger;
            auto& cpu = SNES::cpu;

            // Parse hex-string register values
            auto setReg = [&](const std::string& key, R reg) {
                if (body.contains(key) && body[key].is_string()) {
                    unsigned val = (unsigned)std::stoul(body[key].get<std::string>(), nullptr, 16);
                    cpu.setRegister((unsigned)reg, val);
                }
            };
            setReg("pc", R::RegisterPC);
            setReg("a",  R::RegisterA);
            setReg("x",  R::RegisterX);
            setReg("y",  R::RegisterY);
            setReg("s",  R::RegisterS);
            setReg("d",  R::RegisterD);
            setReg("db", R::RegisterDB);
            setReg("p",  R::RegisterP);

            // Parse boolean flag values from nested "flags" object
            if (body.contains("flags") && body["flags"].is_object()) {
                auto& f = body["flags"];
                if (f.contains("e") && f["e"].is_boolean()) cpu.setFlag(F::FlagE, f["e"].get<bool>());
                if (f.contains("n") && f["n"].is_boolean()) cpu.setFlag(F::FlagN, f["n"].get<bool>());
                if (f.contains("v") && f["v"].is_boolean()) cpu.setFlag(F::FlagV, f["v"].get<bool>());
                if (f.contains("m") && f["m"].is_boolean()) cpu.setFlag(F::FlagM, f["m"].get<bool>());
                if (f.contains("x") && f["x"].is_boolean()) cpu.setFlag(F::FlagX, f["x"].get<bool>());
                if (f.contains("d") && f["d"].is_boolean()) cpu.setFlag(F::FlagD, f["d"].get<bool>());
                if (f.contains("i") && f["i"].is_boolean()) cpu.setFlag(F::FlagI, f["i"].get<bool>());
                if (f.contains("z") && f["z"].is_boolean()) cpu.setFlag(F::FlagZ, f["z"].get<bool>());
                if (f.contains("c") && f["c"].is_boolean()) cpu.setFlag(F::FlagC, f["c"].get<bool>());
            }
            result = getCpuStateJson();
        }, true);
        sendJson(res, result);
    });

    // ── GET /cpu/disassemble — CURRENT INSTRUCTION ONLY ──────────────────────
    // Returns only the single instruction at the current PC, disassembled with
    // the live M/X state at that PC. No look-ahead window: reading ahead and
    // statically decoding future instructions is unreliable and not permitted.
    // To see the next instruction, step and call this again.
    _svr->Get("/cpu/disassemble", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;

        // The look-ahead window was removed. Reject the old parameters loudly
        // rather than silently ignoring them.
        if (req.has_param("addr") || req.has_param("lines")) {
            sendError(res, 400, "PARAMS_REMOVED",
                      "/cpu/disassemble no longer accepts 'addr' or 'lines'. "
                      "It returns only the instruction at the current PC. "
                      "Step to the instruction you want, then call with no params.");
            return;
        }

        json result;
        dispatch([this, &result]() {
            uint32_t pc = SNES::cpu.opcode_pc & 0xFFFFFF;

            char buf[256];
            SNES::cpu.disassemble_opcode(buf, pc, false);

            // Instruction length from the usage map (current PC is, by
            // definition, an executed opcode).
            int len = 1;
            for (int k = 1; k <= 4; ++k) {
                uint32_t next = (pc + k) & 0xFFFFFF;
                if (SNES::cpu.usage[next] & SNES::CPUDebugger::UsageOpcode) {
                    len = k;
                    break;
                }
            }

            json bytes = json::array();
            for (int b = 0; b < len; ++b)
                bytes.push_back((int)SNES::debugger.read(
                    SNES::Debugger::MemorySource::CPUBus, (pc + b) & 0xFFFFFF));

            result = {
                {"addr",  hexStr(pc, 6)},
                {"bytes", bytes},
                {"text",  std::string(buf)},
            };
            std::string cmt = commentForAddress(pc);
            if (!cmt.empty()) result["comment"] = cmt;
        }, true);

        sendJson(res, result);
    });

    // ── GET /cpu/usage?addr=C08000&count=256 ─────────────────────────────────
    _svr->Get("/cpu/usage", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        if (!req.has_param("addr")) {
            sendError(res, 400, "MISSING_PARAM", "Query param 'addr' is required."); return;
        }
        uint32_t addr;
        int count = 256;
        try {
            addr  = (uint32_t)std::stoul(req.get_param_value("addr"), nullptr, 16);
            if (req.has_param("count"))
                count = std::stoi(req.get_param_value("count"));
        } catch (...) {
            sendError(res, 400, "INVALID_PARAM", "Could not parse addr or count."); return;
        }
        count = std::min(std::max(count, 1), 65536);
        json result;
        dispatch([this, &result, addr, count]() {
            using U = SNES::CPUDebugger;
            result = json::array();
            for (int i = 0; i < count; ++i) {
                uint32_t a = (addr + i) & 0xFFFFFF;
                uint8_t  u = SNES::cpu.usage[a];
                result.push_back({
                    {"addr",   hexStr(a, 6)},
                    {"read",   (bool)(u & U::UsageRead)},
                    {"write",  (bool)(u & U::UsageWrite)},
                    {"exec",   (bool)(u & U::UsageExec)},
                    {"opcode", (bool)(u & U::UsageOpcode)},
                    {"flagM",  (bool)(u & U::UsageFlagM)},
                    {"flagX",  (bool)(u & U::UsageFlagX)},
                });
            }
        }, true);
        sendJson(res, result);
    });

    // ── GET /smp/registers ───────────────────────────────────────────────────
    _svr->Get("/smp/registers", [this](const httplib::Request&, httplib::Response& res) {
        if (!requirePaused(res)) return;
        json result;
        dispatch([this, &result]() {
            result = getSmpStateJson();
        }, true);
        sendJson(res, result);
    });

    // ── PUT /smp/registers ───────────────────────────────────────────────────
    _svr->Put("/smp/registers", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_JSON", "Body is not valid JSON."); return; }

        json result;
        dispatch([this, &body, &result]() {
            using R = SNES::SMPDebugger::Register;
            using F = SNES::SMPDebugger;
            auto& smp = SNES::smp;

            // Parse hex-string register values
            auto setReg = [&](const std::string& key, R reg) {
                if (body.contains(key) && body[key].is_string()) {
                    unsigned val = (unsigned)std::stoul(body[key].get<std::string>(), nullptr, 16);
                    smp.setRegister((unsigned)reg, val);
                }
            };
            setReg("pc", R::RegisterPC);
            setReg("a",  R::RegisterA);
            setReg("x",  R::RegisterX);
            setReg("y",  R::RegisterY);
            setReg("sp", R::RegisterS);
            setReg("p",  R::RegisterP);

            // Parse boolean flag values from nested "flags" object
            if (body.contains("flags") && body["flags"].is_object()) {
                auto& f = body["flags"];
                if (f.contains("n") && f["n"].is_boolean()) smp.setFlag(F::FlagN, f["n"].get<bool>());
                if (f.contains("v") && f["v"].is_boolean()) smp.setFlag(F::FlagV, f["v"].get<bool>());
                if (f.contains("p") && f["p"].is_boolean()) smp.setFlag(F::FlagP, f["p"].get<bool>());
                if (f.contains("b") && f["b"].is_boolean()) smp.setFlag(F::FlagB, f["b"].get<bool>());
                if (f.contains("h") && f["h"].is_boolean()) smp.setFlag(F::FlagH, f["h"].get<bool>());
                if (f.contains("i") && f["i"].is_boolean()) smp.setFlag(F::FlagI, f["i"].get<bool>());
                if (f.contains("z") && f["z"].is_boolean()) smp.setFlag(F::FlagZ, f["z"].get<bool>());
                if (f.contains("c") && f["c"].is_boolean()) smp.setFlag(F::FlagC, f["c"].get<bool>());
            }
            result = getSmpStateJson();
        }, true);
        sendJson(res, result);
    });

    // ── GET /smp/disassemble — CURRENT INSTRUCTION ONLY ──────────────────────
    // Returns only the single instruction at the current SMP PC. Same strict
    // no-look-ahead contract as /cpu/disassemble: to see the next instruction,
    // step the SMP and call again.
    _svr->Get("/smp/disassemble", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;

        // Reject the old look-ahead parameters loudly rather than ignoring them.
        if (req.has_param("addr") || req.has_param("lines")) {
            sendError(res, 400, "PARAMS_REMOVED",
                      "/smp/disassemble does not accept 'addr' or 'lines'. "
                      "It returns only the instruction at the current SMP PC. "
                      "Step to the instruction you want, then call with no params.");
            return;
        }

        json result;
        dispatch([this, &result]() {
            uint16_t pc = SNES::smp.opcode_pc;

            char buf[256];
            SNES::smp.disassemble_opcode(buf, pc);

            // Instruction length from the usage map (current PC is, by
            // definition, an executed opcode). Wraps within the 16-bit space.
            int len = 1;
            for (int k = 1; k <= 4; ++k) {
                uint16_t next = (uint16_t)(pc + k);
                if (SNES::smp.usage[next] & SNES::SMPDebugger::UsageOpcode) {
                    len = k;
                    break;
                }
            }

            json bytes = json::array();
            for (int b = 0; b < len; ++b)
                bytes.push_back((int)SNES::debugger.read(
                    SNES::Debugger::MemorySource::APURAM, (uint16_t)(pc + b)));

            result = {
                {"addr",  hexStr(pc, 4)},
                {"bytes", bytes},
                {"text",  std::string(buf)},
            };
        }, true);

        sendJson(res, result);
    });

    // ── POST /smp/step/into ──────────────────────────────────────────────────
    _svr->Post("/smp/step/into", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepInto,
                             false, std::chrono::seconds(30), StepTarget::SMP);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /smp/step/over ──────────────────────────────────────────────────
    _svr->Post("/smp/step/over", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepOver,
                             /*stepOverNew=*/true, std::chrono::seconds(30), StepTarget::SMP);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── POST /smp/step/out ───────────────────────────────────────────────────
    _svr->Post("/smp/step/out", [this](const httplib::Request&, httplib::Response& res) {
        auto result = doStep(SNES::Debugger::StepType::StepOut,
                             false, std::chrono::seconds(30), StepTarget::SMP);
        int status = result.contains("code") ? 408 : 200;
        sendJson(res, result, status);
    });

    // ── GET /memory/{source}?addr=7E0000&count=16 ────────────────────────────
    _svr->Get("/memory/:source", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        std::string srcName = req.path_params.at("source");
        SNES::Debugger::MemorySource src;
        if (!parseSource(srcName, src)) {
            sendError(res, 400, "INVALID_SOURCE", "Unknown memory source: " + srcName);
            return;
        }
        if (!req.has_param("addr")) {
            sendError(res, 400, "MISSING_PARAM", "'addr' is required."); return;
        }
        uint32_t addr;
        int count = 256;
        try {
            addr  = (uint32_t)std::stoul(req.get_param_value("addr"), nullptr, 16);
            if (req.has_param("count"))
                count = std::stoi(req.get_param_value("count"));
        } catch (...) {
            sendError(res, 400, "INVALID_PARAM", "Could not parse addr or count."); return;
        }
        json result;
        dispatch([this, &result, srcName, addr, count]() {
            result = readMemory(srcName, addr, count);
        }, true);
        sendJson(res, result);
    });

    // ── PUT /memory/{source}?addr=7E0000  body: {"data":[0,1,2,...]} ─────────
    _svr->Put("/memory/:source", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        std::string srcName = req.path_params.at("source");
        SNES::Debugger::MemorySource src;
        if (!parseSource(srcName, src)) {
            sendError(res, 400, "INVALID_SOURCE", "Unknown memory source: " + srcName);
            return;
        }
        if (!req.has_param("addr")) {
            sendError(res, 400, "MISSING_PARAM", "'addr' is required."); return;
        }
        uint32_t addr;
        try { addr = (uint32_t)std::stoul(req.get_param_value("addr"), nullptr, 16); }
        catch (...) { sendError(res, 400, "INVALID_PARAM", "Could not parse addr."); return; }

        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_JSON", "Body is not valid JSON."); return; }

        if (!body.contains("data") || !body["data"].is_array()) {
            sendError(res, 400, "MISSING_FIELD", "'data' array is required."); return;
        }
        std::vector<uint8_t> data;
        for (auto& elem : body["data"]) {
            if (!elem.is_number_integer()) {
                sendError(res, 400, "INVALID_DATA", "data elements must be integers."); return;
            }
            data.push_back((uint8_t)elem.get<int>());
        }
        if (data.size() > 4096) {
            sendError(res, 400, "TOO_LARGE", "data array exceeds 4096-byte limit."); return;
        }
        dispatch([this, srcName, addr, data]() {
            writeMemory(srcName, addr, data);
        }, true);
        sendJson(res, {{"written", (int)data.size()}, {"addr", hexStr(addr, 6)}});
    });

    // ── POST /memory/{source}/dump  body: {"addr":"7E8000","count":22227,"path":"/tmp/out.bin"} ──
    _svr->Post("/memory/:source/dump", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requirePaused(res)) return;
        std::string srcName = req.path_params.at("source");
        SNES::Debugger::MemorySource src;
        if (!parseSource(srcName, src)) {
            sendError(res, 400, "INVALID_SOURCE", "Unknown memory source: " + srcName);
            return;
        }

        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return; }

        if (!body.contains("addr") || !body.contains("count") || !body.contains("path")) {
            sendError(res, 400, "MISSING_PARAM", "'addr', 'count', and 'path' are required.");
            return;
        }

        uint32_t addr, count;
        std::string path;
        try {
            addr  = (uint32_t)std::stoul(body["addr"].get<std::string>(), nullptr, 16);
            count = body["count"].get<uint32_t>();
            path  = body["path"].get<std::string>();
        } catch (...) {
            sendError(res, 400, "INVALID_PARAM",
                      "addr must be a hex string, count must be an integer, path must be a string.");
            return;
        }
        if (count == 0 || count > 0x1000000) {
            sendError(res, 400, "INVALID_PARAM", "count must be between 1 and 16777216.");
            return;
        }

        long result = 0;
        dispatch([this, &result, srcName, addr, count, path]() {
            result = dumpMemoryToFile(srcName, addr, count, path);
        }, true);

        if (result == -1) {
            sendError(res, 500, "FILE_ERROR", "Could not open file for writing: " + path);
            return;
        }
        if (result == -2) {
            sendError(res, 400, "BAD_SOURCE", "Unknown memory source.");
            return;
        }
        sendJson(res, {
            {"source",  srcName},
            {"addr",    hexStr(addr, 6)},
            {"count",   (int)count},
            {"path",    path},
            {"written", (int)result}
        });
    });

    // ── POST /screen/dump  body: {"path":"/tmp/screen.png"} ──────────────────
    // Writes the most recently rendered frame as a PNG. Does not require paused
    // state — a dump while running captures the last rendered frame.
    _svr->Post("/screen/dump", [this](const httplib::Request& req, httplib::Response& res) {
        if (!requireLoaded(res)) return;

        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_BODY", "Expected JSON body."); return; }

        if (!body.contains("path")) {
            sendError(res, 400, "MISSING_PARAM", "'path' is required.");
            return;
        }
        std::string path = body["path"].get<std::string>();

        bool ok = false;
        bool hadFrame = false;
        int w = 0, h = 0;
        dispatch([&]() {
            hadFrame = !interface.lastFrame.isNull();
            if (hadFrame) {
                w = interface.lastFrame.width();
                h = interface.lastFrame.height();
                ok = interface.saveScreenToFile(path.c_str());
            }
        }, true);

        if (!hadFrame) {
            sendError(res, 409, "NO_FRAME",
                      "No frame has been rendered yet. Run the emulator briefly, "
                      "then pause and retry.");
            return;
        }
        if (!ok) {
            sendError(res, 500, "FILE_ERROR", "Could not write PNG to: " + path);
            return;
        }
        sendJson(res, { {"path", path}, {"width", w}, {"height", h} });
    });

    // ── GET /breakpoints ─────────────────────────────────────────────────────
    _svr->Get("/breakpoints", [this](const httplib::Request&, httplib::Response& res) {
        json result;
        dispatch([this, &result]() {
            result = json::array();
            for (unsigned i = 0; i < SNES::debugger.breakpoint.size(); ++i) {
                result.push_back(breakpointToJson(i, SNES::debugger.breakpoint[i]));
            }
        }, true);
        sendJson(res, result);
    });

    // ── POST /breakpoints ────────────────────────────────────────────────────
    // Required body fields: mode (array of "Exec"/"Read"/"Write"), source (string)
    // Optional: addr (hex string, default "000000"), addrEnd (hex string),
    //           data (int -1..255, default -1), compare (string, default "Equal")
    _svr->Post("/breakpoints", [this](const httplib::Request& req, httplib::Response& res) {
        json body;
        try { body = json::parse(req.body); }
        catch (...) { sendError(res, 400, "INVALID_JSON", "Body is not valid JSON."); return; }

        if (!body.contains("mode") || !body["mode"].is_array() || body["mode"].empty()) {
            sendError(res, 400, "MISSING_FIELD", "'mode' array is required."); return;
        }
        if (!body.contains("source") || !body["source"].is_string()) {
            sendError(res, 400, "MISSING_FIELD", "'source' string is required."); return;
        }

        SNES::Debugger::Breakpoint bp;

        // source
        using BPSource = SNES::Debugger::Breakpoint::Source;
        std::string srcStr = body["source"].get<std::string>();
        if      (srcStr == "CPUBus")  bp.source = BPSource::CPUBus;
        else if (srcStr == "APURAM")  bp.source = BPSource::APURAM;
        else if (srcStr == "DSP")     bp.source = BPSource::DSP;
        else if (srcStr == "VRAM")    bp.source = BPSource::VRAM;
        else if (srcStr == "OAM")     bp.source = BPSource::OAM;
        else if (srcStr == "CGRAM")   bp.source = BPSource::CGRAM;
        else if (srcStr == "SA1Bus")  bp.source = BPSource::SA1Bus;
        else if (srcStr == "SFXBus")  bp.source = BPSource::SFXBus;
        else if (srcStr == "SGBBus")  bp.source = BPSource::SGBBus;
        else { sendError(res, 400, "INVALID_SOURCE", "Unknown source: " + srcStr); return; }

        // mode flags
        using BPMode = SNES::Debugger::Breakpoint::Mode;
        bp.mode = 0;
        for (auto& m : body["mode"]) {
            if (!m.is_string()) { sendError(res, 400, "INVALID_MODE", "mode elements must be strings."); return; }
            std::string ms = m.get<std::string>();
            if      (ms == "Exec")  bp.mode |= (unsigned)BPMode::Exec;
            else if (ms == "Read")  bp.mode |= (unsigned)BPMode::Read;
            else if (ms == "Write") bp.mode |= (unsigned)BPMode::Write;
            else { sendError(res, 400, "INVALID_MODE", "Unknown mode: " + ms); return; }
        }
        if (bp.mode == 0) { sendError(res, 400, "INVALID_MODE", "At least one mode is required."); return; }

        // addr (optional, default 0). A list -- addresses separated by commas or spaces, each
        // optionally "ADDR=N" to give that entry its own data value -- adds one breakpoint per
        // entry with the other fields shared, and answers with a count instead of one record.
        std::vector<std::pair<unsigned, int>> addrList;
        bool isList = false;
        if (body.contains("addr") && body["addr"].is_string()) {
            std::string text = body["addr"].get<std::string>();
            isList = text.find_first_of(", =") != std::string::npos;
            if (!isList) {
                try { bp.addr = (unsigned)std::stoul(text, nullptr, 16); }
                catch (...) { sendError(res, 400, "INVALID_PARAM", "Cannot parse addr."); return; }
            } else {
                size_t pos = 0;
                while (pos < text.size()) {
                    size_t end = text.find_first_of(", ", pos);
                    if (end == std::string::npos) end = text.size();
                    std::string tok = text.substr(pos, end - pos);
                    pos = end + 1;
                    if (tok.empty()) continue;
                    try {
                        size_t eq = tok.find('=');
                        unsigned a = (unsigned)std::stoul(tok.substr(0, eq), nullptr, 16);
                        int d = eq == std::string::npos ? -2 : std::stoi(tok.substr(eq + 1));
                        addrList.push_back({a, d});
                    } catch (...) { sendError(res, 400, "INVALID_PARAM", "Cannot parse addr entry: " + tok); return; }
                }
            }
        }

        // addrEnd (optional)
        if (body.contains("addrEnd") && body["addrEnd"].is_string()) {
            try { bp.addr_end = (unsigned)std::stoul(body["addrEnd"].get<std::string>(), nullptr, 16); }
            catch (...) { sendError(res, 400, "INVALID_PARAM", "Cannot parse addrEnd."); return; }
        }

        // data (optional, default -1)
        if (body.contains("data") && body["data"].is_number_integer())
            bp.data = body["data"].get<int>();

        // once (optional, default false): auto-remove the moment it first fires
        if (body.contains("once") && body["once"].is_boolean())
            bp.once = body["once"].get<bool>();

        // compare (optional, default Equal)
        if (body.contains("compare") && body["compare"].is_string()) {
            using Cmp = SNES::Debugger::Breakpoint::Compare;
            std::string cmpStr = body["compare"].get<std::string>();
            if      (cmpStr == "Equal")        bp.compare = Cmp::Equal;
            else if (cmpStr == "NotEqual")     bp.compare = Cmp::NotEqual;
            else if (cmpStr == "Less")         bp.compare = Cmp::Less;
            else if (cmpStr == "LessEqual")    bp.compare = Cmp::LessEqual;
            else if (cmpStr == "Greater")      bp.compare = Cmp::Greater;
            else if (cmpStr == "GreaterEqual") bp.compare = Cmp::GreaterEqual;
            else { sendError(res, 400, "INVALID_COMPARE", "Unknown compare: " + cmpStr); return; }
        }

        if (isList) {
            dispatch([this, bp, &addrList]() mutable {
                for (auto& entry : addrList) {
                    SNES::Debugger::Breakpoint one = bp;
                    one.addr = entry.first;
                    if (entry.second != -2) one.data = entry.second;
                    SNES::debugger.breakpoint.append(one);
                }
                SNES::debugger.breakpoint_changed();
            }, true);
            sendJson(res, {{"added", (int)addrList.size()}}, 201);
            return;
        }

        json result;
        dispatch([this, bp, &result]() mutable {
            SNES::debugger.breakpoint.append(bp);
            SNES::debugger.breakpoint_changed();
            int idx = (int)SNES::debugger.breakpoint.size() - 1;
            result = breakpointToJson(idx, SNES::debugger.breakpoint[idx]);
        }, true);
        sendJson(res, result, 201);
    });

    // ── DELETE /breakpoints/:index ───────────────────────────────────────────
    _svr->Delete("/breakpoints/:index", [this](const httplib::Request& req, httplib::Response& res) {
        int idx;
        try { idx = std::stoi(req.path_params.at("index")); }
        catch (...) { sendError(res, 400, "INVALID_PARAM", "index must be an integer."); return; }

        json result;
        bool found = false;
        dispatch([this, idx, &result, &found]() {
            if (idx < 0 || (unsigned)idx >= SNES::debugger.breakpoint.size()) return;
            found = true;
            result = breakpointToJson(idx, SNES::debugger.breakpoint[idx]);
            SNES::debugger.breakpoint.remove(idx);
            SNES::debugger.breakpoint_changed();
        }, true);
        if (!found) { sendError(res, 404, "NOT_FOUND", "No breakpoint at index."); return; }
        sendJson(res, {{"deleted", result}});
    });

    // ── DELETE /breakpoints ──────────────────────────────────────────────────
    // With no query params: clears every breakpoint.
    // With addr + source + mode query params: a targeted delete that removes
    // every breakpoint whose address, source, and exact mode-set match. This
    // avoids the index-lookup/renumber dance of DELETE /breakpoints/:index —
    // callers delete by the same key they added with. All three params are
    // required for a filtered delete; mode is a comma-separated list
    // (e.g. mode=Exec or mode=Read,Write) matched as an exact set.
    _svr->Delete("/breakpoints", [this](const httplib::Request& req, httplib::Response& res) {
        bool filtered = req.has_param("addr") || req.has_param("source") || req.has_param("mode");

        if (!filtered) {
            int cleared = 0;
            dispatch([this, &cleared]() {
                cleared = (int)SNES::debugger.breakpoint.size();
                SNES::debugger.breakpoint.reset();
                SNES::debugger.breakpoint_changed();
            }, true);
            sendJson(res, {{"cleared", cleared}});
            return;
        }

        if (!req.has_param("addr") || !req.has_param("source") || !req.has_param("mode")) {
            sendError(res, 400, "MISSING_FIELD",
                      "Filtered delete requires 'addr', 'source', and 'mode' query params.");
            return;
        }

        // addr
        unsigned filterAddr;
        try { filterAddr = (unsigned)std::stoul(req.get_param_value("addr"), nullptr, 16); }
        catch (...) { sendError(res, 400, "INVALID_PARAM", "Cannot parse addr."); return; }

        // source
        using BPSource = SNES::Debugger::Breakpoint::Source;
        BPSource filterSource;
        std::string srcStr = req.get_param_value("source");
        if      (srcStr == "CPUBus")  filterSource = BPSource::CPUBus;
        else if (srcStr == "APURAM")  filterSource = BPSource::APURAM;
        else if (srcStr == "DSP")     filterSource = BPSource::DSP;
        else if (srcStr == "VRAM")    filterSource = BPSource::VRAM;
        else if (srcStr == "OAM")     filterSource = BPSource::OAM;
        else if (srcStr == "CGRAM")   filterSource = BPSource::CGRAM;
        else if (srcStr == "SA1Bus")  filterSource = BPSource::SA1Bus;
        else if (srcStr == "SFXBus")  filterSource = BPSource::SFXBus;
        else if (srcStr == "SGBBus")  filterSource = BPSource::SGBBus;
        else { sendError(res, 400, "INVALID_SOURCE", "Unknown source: " + srcStr); return; }

        // mode (comma-separated list, matched as an exact set)
        using BPMode = SNES::Debugger::Breakpoint::Mode;
        unsigned filterMode = 0;
        std::string modeStr = req.get_param_value("mode");
        for (size_t pos = 0; pos < modeStr.size(); ) {
            size_t comma = modeStr.find(',', pos);
            size_t len   = (comma == std::string::npos) ? modeStr.size() - pos : comma - pos;
            std::string ms = modeStr.substr(pos, len);
            if      (ms == "Exec")  filterMode |= (unsigned)BPMode::Exec;
            else if (ms == "Read")  filterMode |= (unsigned)BPMode::Read;
            else if (ms == "Write") filterMode |= (unsigned)BPMode::Write;
            else if (!ms.empty()) { sendError(res, 400, "INVALID_MODE", "Unknown mode: " + ms); return; }
            pos = (comma == std::string::npos) ? modeStr.size() : comma + 1;
        }
        if (filterMode == 0) { sendError(res, 400, "INVALID_MODE", "At least one mode is required."); return; }

        json deletedArr = json::array();
        dispatch([this, filterAddr, filterSource, filterMode, &deletedArr]() {
            std::vector<int> hits;
            for (unsigned i = 0; i < SNES::debugger.breakpoint.size(); ++i) {
                const auto& bp = SNES::debugger.breakpoint[i];
                if (bp.addr == filterAddr && bp.source == filterSource && bp.mode == filterMode)
                    hits.push_back((int)i);
            }
            for (int i : hits)
                deletedArr.push_back(breakpointToJson(i, SNES::debugger.breakpoint[i]));
            // Remove back-to-front so earlier indices stay valid as we go.
            for (auto it = hits.rbegin(); it != hits.rend(); ++it)
                SNES::debugger.breakpoint.remove(*it);
            SNES::debugger.breakpoint_changed();
        }, true);

        if (deletedArr.empty()) {
            sendError(res, 404, "NOT_FOUND", "No breakpoint matches addr/source/mode.");
            return;
        }
        sendJson(res, {{"deleted", deletedArr}, {"count", deletedArr.size()}});
    });

    // ── GET /openapi.json ────────────────────────────────────────────────────
    _svr->Get("/openapi.json", [](const httplib::Request&, httplib::Response& res) {
        static const std::string openapi = R"OPENAPI(
{
  "openapi": "3.0.3",
  "info": {
    "title": "bsnes-plus Debug API",
    "version": "1.0.0",
    "description": "Embedded HTTP debug API for bsnes-plus. Exposes CPU state, memory, breakpoints and execution control for external tooling. All SNES addresses are uppercase hex strings zero-padded to 6 digits (e.g. \"C0A3F2\"). Register values are uppercase hex strings. Flag values are booleans."
  },
  "servers": [{ "url": "http://127.0.0.1:5744" }],

  "components": {
    "schemas": {

      "CpuRegisters": {
        "type": "object",
        "description": "65C816 register values as uppercase hex strings.",
        "properties": {
          "pc": { "type": "string", "example": "C0A3F2" },
          "a":  { "type": "string", "example": "0042" },
          "x":  { "type": "string", "example": "0001" },
          "y":  { "type": "string", "example": "0000" },
          "s":  { "type": "string", "example": "01FF" },
          "d":  { "type": "string", "example": "0000" },
          "db": { "type": "string", "example": "C0" },
          "p":  { "type": "string", "example": "30" }
        }
      },

      "CpuFlags": {
        "type": "object",
        "description": "65C816 processor status flags.",
        "properties": {
          "e": { "type": "boolean", "description": "Emulation mode" },
          "n": { "type": "boolean", "description": "Negative" },
          "v": { "type": "boolean", "description": "Overflow" },
          "m": { "type": "boolean", "description": "Accumulator width (true=8-bit)" },
          "x": { "type": "boolean", "description": "Index width (true=8-bit)" },
          "d": { "type": "boolean", "description": "Decimal mode" },
          "i": { "type": "boolean", "description": "IRQ disable" },
          "z": { "type": "boolean", "description": "Zero" },
          "c": { "type": "boolean", "description": "Carry" }
        }
      },

      "CpuState": {
        "type": "object",
        "properties": {
          "registers": { "$ref": "#/components/schemas/CpuRegisters" },
          "flags":     { "$ref": "#/components/schemas/CpuFlags" }
        }
      },

      "TraceState": {
        "type": "object",
        "properties": {
          "enabled":         { "type": "boolean", "description": "The CPU 'Trace' checkbox." },
          "mask":            { "type": "boolean", "description": "The 'Enable trace mask' toolbar button." },
          "listening":       { "type": "boolean", "description": "The trace socket is open on port 27015." },
          "clientConnected": { "type": "boolean", "description": "A trace client has connected and is receiving the trace." }
        }
      },

      "SmpRegisters": {
        "type": "object",
        "description": "SPC700 (S-SMP) register values as uppercase hex strings.",
        "properties": {
          "pc": { "type": "string", "example": "0200", "description": "16-bit program counter." },
          "a":  { "type": "string", "example": "12", "description": "8-bit accumulator." },
          "x":  { "type": "string", "example": "00", "description": "8-bit X index." },
          "y":  { "type": "string", "example": "00", "description": "8-bit Y index." },
          "sp": { "type": "string", "example": "EF", "description": "8-bit stack pointer (stack lives in page $01xx)." },
          "p":  { "type": "string", "example": "02", "description": "Processor status word (PSW) byte." }
        }
      },

      "SmpFlags": {
        "type": "object",
        "description": "SPC700 processor status word (PSW) flags.",
        "properties": {
          "n": { "type": "boolean", "description": "Negative" },
          "v": { "type": "boolean", "description": "Overflow" },
          "p": { "type": "boolean", "description": "Direct page select (true=page $01xx)" },
          "b": { "type": "boolean", "description": "Break" },
          "h": { "type": "boolean", "description": "Half-carry" },
          "i": { "type": "boolean", "description": "Interrupt enable" },
          "z": { "type": "boolean", "description": "Zero" },
          "c": { "type": "boolean", "description": "Carry" }
        }
      },

      "SmpState": {
        "type": "object",
        "properties": {
          "registers": { "$ref": "#/components/schemas/SmpRegisters" },
          "flags":     { "$ref": "#/components/schemas/SmpFlags" }
        }
      },

      "BreakResult": {
        "type": "object",
        "description": "Returned by break and all step endpoints after execution halts.",
        "properties": {
          "paused":        { "type": "boolean" },
          "breakEvent":    { "type": "string",
                             "enum": ["CPUStep","BreakpointHit","SMPStep","SA1Step","SFXStep","SGBStep","None"] },
          "breakpointHit": { "type": "integer",
                             "description": "Index of triggered breakpoint, or -1." },
          "opcodeAddr":    { "type": "string", "example": "C0A3F2" },
          "disasm":        { "type": "string",
                             "example": "C0/A3F2 LDA #$01" },
          "cpu":           { "$ref": "#/components/schemas/CpuState" },
          "smp":           { "$ref": "#/components/schemas/SmpState",
                             "description": "SPC700 state at the break. opcodeAddr/disasm above always describe the CPU; smpOpcodeAddr/smpDisasm describe the SMP." },
          "smpOpcodeAddr": { "type": "string", "example": "02E5",
                             "description": "Address of the SPC700 instruction the SMP is at." },
          "smpDisasm":     { "type": "string",
                             "description": "Disassembly of that SPC700 instruction, with the SMP registers." },
          "breakpoint":    { "$ref": "#/components/schemas/Breakpoint",
                             "description": "The breakpoint that fired, when breakEvent is BreakpointHit. Its source tells an S-CPU stop (CPUBus) from an SPC700 stop (APURAM, DSP)." },
          "frame":         { "type": "integer",
                             "description": "Frames shown since bsnes started. A movie answer's startFrame is this count when the movie began, so frame - startFrame places a stop in the movie." },
          "access":        { "$ref": "#/components/schemas/Access",
                             "description": "What the S-CPU instruction last executed read and wrote. After a single step, the stepped instruction's." },
          "smpAccess":     { "$ref": "#/components/schemas/Access",
                             "description": "The same for the SPC700." }
        }
      },

      "Access": {
        "type": "object",
        "description": "The data accesses of one instruction, a byte at a time, in the order it made them, each with the value it carried. Recorded as the instruction makes them: nothing is read to answer. Not in it: the instruction's own opcode and operand fetches, an interrupt's entry, DMA.",
        "properties": {
          "pc":       { "type": "string", "description": "The instruction's address.", "example": "C08000" },
          "accesses": { "type": "array", "items": { "type": "object",
                        "description": "{\"read\": address} or {\"write\": address}, and \"value\": the byte.",
                        "example": { "write": "7E1234", "value": "5A" } } },
          "overflow": { "type": "boolean", "description": "Present when the instruction made more accesses than the 32 kept." }
        }
      },

      "StatusResult": {
        "type": "object",
        "properties": {
          "paused":     { "type": "boolean" },
          "loaded":     { "type": "boolean",
                          "description": "True if a cartridge is loaded." },
          "breakEvent": { "type": "string",
                          "enum": ["CPUStep","BreakpointHit","SMPStep","SA1Step","SFXStep","SGBStep","None"] },
          "cpu":        { "description": "Null when not paused.",
                          "oneOf": [
                            { "$ref": "#/components/schemas/CpuState" },
                            { "type": "null" }
                          ]}
        },
        "description": "While paused with a cartridge loaded, the answer also carries every BreakResult field (opcodeAddr, disasm, smp, smpOpcodeAddr, smpDisasm, frame, breakpointHit, comment)."
      },

      "DisassemblyLine": {
        "type": "object",
        "properties": {
          "addr":  { "type": "string", "example": "C0A3F2" },
          "bytes": { "type": "array", "items": { "type": "integer" },
                     "description": "Raw opcode and operand bytes." },
          "text":  { "type": "string", "example": "C0/A3F2 LDA #$01" }
        }
      },

      "UsageFlagEntry": {
        "type": "object",
        "properties": {
          "addr":   { "type": "string", "example": "C0A3F2" },
          "exec":   { "type": "boolean" },
          "opcode": { "type": "boolean" },
          "read":   { "type": "boolean" },
          "write":  { "type": "boolean" },
          "flagM":  { "type": "boolean",
                      "description": "M flag value recorded at last execution." },
          "flagX":  { "type": "boolean",
                      "description": "X flag value recorded at last execution." }
        }
      },

      "MemoryReadResult": {
        "type": "object",
        "properties": {
          "source": { "type": "string", "example": "cpu" },
          "addr":   { "type": "string", "example": "7E0000" },
          "count":  { "type": "integer" },
          "data":   { "type": "array", "items": { "type": "integer",
                                                   "minimum": 0,
                                                   "maximum": 255 } }
        }
      },

      "Breakpoint": {
        "type": "object",
        "properties": {
          "index":   { "type": "integer" },
          "addr":    { "type": "string", "example": "C0A3F2" },
          "addrEnd": { "type": "string",
                       "description": "End of address range. Omitted for single-address breakpoints." },
          "data":    { "type": "integer",
                       "description": "-1 means no data condition." },
          "compare": { "type": "string",
                       "enum": ["Equal","NotEqual","Less","LessEqual","Greater","GreaterEqual"] },
          "mode":    { "type": "array",
                       "items": { "type": "string", "enum": ["Exec","Read","Write"] } },
          "source":  { "type": "string",
                       "enum": ["CPUBus","APURAM","DSP","VRAM","OAM","CGRAM","SA1Bus","SFXBus","SGBBus"] },
          "counter": { "type": "integer",
                       "description": "Number of times this breakpoint has been hit." },
          "once":    { "type": "boolean",
                       "description": "If true, the breakpoint is auto-removed the moment it fires." }
        }
      },

      "Error": {
        "type": "object",
        "properties": {
          "error":   { "type": "string", "description": "Machine-readable error code." },
          "message": { "type": "string", "description": "Human-readable description." }
        }
      }
    },

    "responses": {
      "NotPaused": {
        "description": "Emulator is not paused. POST /break first.",
        "content": { "application/json": {
          "schema": { "$ref": "#/components/schemas/Error" }
        }}
      },
      "NoCartridge": {
        "description": "No cartridge is loaded.",
        "content": { "application/json": {
          "schema": { "$ref": "#/components/schemas/Error" }
        }}
      }
    }
  },

  "paths": {

    "/status": {
      "get": {
        "summary": "Emulator status",
        "operationId": "getStatus",
        "description": "Returns current execution state. Safe to call at any time regardless of pause state.",
        "responses": {
          "200": { "description": "OK",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/StatusResult" }
                   }}}
        }
      }
    },

    "/break": {
      "post": {
        "summary": "Break execution",
        "operationId": "postBreak",
        "description": "Pauses the emulator immediately and returns the current CPU state.",
        "responses": {
          "200": { "description": "Execution paused",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}}
        }
      }
    },

    "/resume": {
      "post": {
        "summary": "Resume execution",
        "operationId": "postResume",
        "description": "Releases the emulator to run until the next break event. Returns immediately without waiting.",
        "responses": {
          "200": { "description": "Accepted",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                                 "properties": { "accepted": { "type": "boolean" } } }
                   }}}
        }
      }
    },

    "/run": {
      "post": {
        "summary": "Run at full speed",
        "operationId": "postRun",
        "description": "Exits debug mode entirely. The emulator runs without breaking on steps or breakpoints.",
        "responses": {
          "200": { "description": "Accepted",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                                 "properties": { "accepted": { "type": "boolean" } } }
                   }}}
        }
      }
    },

    "/step/into": {
      "post": {
        "summary": "Step into one instruction",
        "operationId": "stepInto",
        "description": "Executes exactly one CPU instruction and returns the resulting state. Blocks until complete.",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/step/over": {
      "post": {
        "summary": "Step over one instruction",
        "operationId": "stepOver",
        "description": "Executes one instruction, stepping over JSR/JSL calls rather than entering them.",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/step/out": {
      "post": {
        "summary": "Step out of subroutine",
        "operationId": "stepOut",
        "description": "Runs until the current subroutine returns (RTS/RTL/RTI).",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/step/vblank": {
      "post": { "summary": "Run to next VBlank", "operationId": "stepVBlank",
        "responses": { "200": { "description": "Reached VBlank",
          "content": { "application/json": { "schema": { "$ref": "#/components/schemas/BreakResult" } } } },
          "408": { "description": "Timed out" } } }
    },
    "/step/hblank": {
      "post": { "summary": "Run to next HBlank", "operationId": "stepHBlank",
        "responses": { "200": { "description": "Reached HBlank",
          "content": { "application/json": { "schema": { "$ref": "#/components/schemas/BreakResult" } } } },
          "408": { "description": "Timed out" } } }
    },
    "/step/nmi": {
      "post": { "summary": "Run to next NMI", "operationId": "stepNMI",
        "responses": { "200": { "description": "Reached NMI",
          "content": { "application/json": { "schema": { "$ref": "#/components/schemas/BreakResult" } } } },
          "408": { "description": "Timed out" } } }
    },
    "/step/irq": {
      "post": { "summary": "Run to next IRQ", "operationId": "stepIRQ",
        "responses": { "200": { "description": "Reached IRQ",
          "content": { "application/json": { "schema": { "$ref": "#/components/schemas/BreakResult" } } } },
          "408": { "description": "Timed out" } } }
    },

    "/reset": {
      "post": {
        "summary": "Reset the SNES",
        "operationId": "reset",
        "description": "Sends a soft reset signal to the SNES. Requires a loaded cartridge with power on. The emulator continues running after reset — use POST /break to pause at the reset vector.",
        "responses": {
          "200": { "description": "Reset sent",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": { "accepted": { "type": "boolean" } } }
                   }}},
          "409": { "description": "No cartridge loaded or power is off." }
        }
      }
    },

    "/reload": {
      "post": {
        "summary": "Reload the current ROM from disk",
        "operationId": "reload",
        "description": "Reloads the currently loaded cartridge file from disk, resetting all emulator state. Useful after modifying the ROM file externally.",
        "responses": {
          "200": { "description": "Reloaded",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "accepted": { "type": "boolean" },
                         "name": { "type": "string" }
                       }}
                   }}},
          "409": { "description": "No ROM currently loaded." }
        }
      }
    },

    "/power-cycle": {
      "post": {
        "summary": "Power cycle the SNES",
        "operationId": "powerCycle",
        "description": "Performs a hard reset (power off then power on). Equivalent to flipping the physical power switch. Requires a loaded cartridge.",
        "responses": {
          "200": { "description": "Power cycled",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": { "accepted": { "type": "boolean" } } }
                   }}},
          "409": { "description": "No cartridge is loaded." }
        }
      }
    },

    "/cartridge/load": {
      "post": {
        "summary": "Load a cartridge from a filesystem path",
        "operationId": "loadCartridge",
        "description": "Loads a ROM file by absolute filesystem path. Unloads any currently loaded cartridge first, saving its SRAM. Supports .sfc files. Applies BPS/UPS/IPS patches automatically if present alongside the ROM.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["path"],
              "properties": {
                "path": { "type": "string",
                          "description": "Absolute filesystem path to the ROM file.",
                          "example": "/home/user/roms/secret_of_mana.sfc" }
              }}
          }}
        },
        "responses": {
          "200": { "description": "Cartridge loaded",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "loaded": { "type": "boolean" },
                         "name":   { "type": "string",
                                     "description": "Game title decoded from the ROM header." },
                         "path":   { "type": "string" }
                       }}
                   }}},
          "400": { "description": "Missing or invalid request body." },
          "422": { "description": "File not found or not a valid ROM." }
        }
      }
    },

    "/state/load": {
      "post": {
        "summary": "Load a quick-save state by slot",
        "operationId": "loadState",
        "description": "Loads a bsnes-plus quick-save state. Slot N loads the '<rom>-N.bst' file from the configured state directory (slot 1 = <rom>-1.bst). Requires a loaded cartridge with power on; restores full CPU/PPU/APU/WRAM/VRAM/CGRAM/OAM state.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["slot"],
              "properties": {
                "slot": { "type": "integer", "minimum": 1,
                          "description": "Quick-save slot number matching the -N.bst filename suffix.",
                          "example": 1 }
              }}
          }}
        },
        "responses": {
          "200": { "description": "State loaded",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "loaded": { "type": "boolean" },
                         "slot":   { "type": "integer" }
                       }}
                   }}},
          "400": { "description": "Missing or invalid slot." },
          "409": { "description": "No cartridge loaded, or power is off." },
          "422": { "description": "State file does not exist or could not be loaded." }
        }
      }
    },

    "/state/load-file": {
      "post": {
        "summary": "Load a save state from an arbitrary path",
        "operationId": "loadStateFile",
        "description": "Loads a bsnes-plus save state (.bst) from an arbitrary filesystem path, not restricted to the numbered quick-save slots. Requires a loaded cartridge with power on; restores full CPU/PPU/APU/WRAM/VRAM/CGRAM/OAM state.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["path"],
              "properties": {
                "path": { "type": "string",
                          "description": "Absolute filesystem path to a .bst save-state file.",
                          "example": "/home/user/som-ending.bst" }
              }}
          }}
        },
        "responses": {
          "200": { "description": "State loaded",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "loaded": { "type": "boolean" },
                         "path":   { "type": "string" }
                       }}
                   }}},
          "400": { "description": "Missing or invalid path." },
          "409": { "description": "No cartridge loaded, or power is off." },
          "422": { "description": "State file does not exist or could not be loaded." }
        }
      }
    },

    "/movie/play": {
      "post": {
        "summary": "Play back a recorded movie (.bsv)",
        "operationId": "playMovie",
        "description": "Replays a recorded bsnes movie the way the UI's Play Movie does: loads the save state embedded at the start of the recording, then free-runs the emulator at real time while the recorded controller input is replayed, until the movie reaches EOF. Requires a loaded cartridge with power on that supports save states; the .bsv must match the loaded cartridge (CRC32). On EOF the emulator is paused at the movie's end (stopped='completed'). If a breakpoint fires during playback, the emulator is left paused at the breakpoint (stopped='breakpoint' with break details) with the movie still armed: POST /resume continues it to the next breakpoint or to its end, where the emulator pauses again. The call blocks for roughly the movie's wall-clock length.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["path"],
              "properties": {
                "path": { "type": "string",
                          "description": "Absolute filesystem path to a .bsv movie file recorded on the loaded cartridge.",
                          "example": "/home/user/som-20260804-101500.bsv" }
              }}
          }}
        },
        "responses": {
          "200": { "description": "Movie finished, or stopped early at a breakpoint",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "played":        { "type": "string" },
                         "stopped":       { "type": "string", "enum": ["completed", "breakpoint"] },
                         "breakpointHit": { "type": "integer", "description": "Index of the breakpoint that fired (only when stopped='breakpoint')." },
                         "opcodeAddr":    { "type": "string", "description": "PC at the breakpoint (only when stopped='breakpoint')." },
                         "disasm":        { "type": "string", "description": "Disassembly at the breakpoint (only when stopped='breakpoint')." },
                         "cpu":           { "type": "object", "description": "CPU registers/flags where the emulator is paused." },
                         "startFrame":    { "type": "integer", "description": "The frame count when the movie began. The answer also carries every BreakResult field, so frame - startFrame places the stop in the movie." }
                       }}
                   }}},
          "400": { "description": "Missing or invalid 'path', or malformed JSON body." },
          "408": { "description": "Movie did not finish within the time limit." },
          "409": { "description": "No cartridge loaded, or power is off." },
          "422": { "description": "Cartridge lacks save-state support, movie file not found, or the movie does not match the loaded cartridge." },
          "503": { "$ref": "#/components/responses/NoCartridge" }
        }
      }
    },

    "/trace": {
      "get": {
        "summary": "Read the trace-log state",
        "operationId": "getTrace",
        "description": "Returns the debugger's CPU 'Trace' checkbox and the 'Enable trace mask' toolbar button, plus the trace socket's state: listening (Trace is on and port 27015 is open) and clientConnected (a trace client such as Diz's live capture has connected). Does not require paused.",
        "responses": {
          "200": { "description": "OK",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/TraceState" }
                   }}}
        }
      },
      "post": {
        "summary": "Turn the trace log on or off",
        "operationId": "setTrace",
        "description": "Sets the debugger's trace controls exactly as clicking them would. Turning 'enabled' on starts listening on port 27015 and returns at once; the trace client connects afterwards, and emulation stalls only once the trace queues fill with no client to drain them. Turning it off first sends everything still queued to the client and then closes the socket, so the client reads the whole trace followed by EOF; the call blocks until that drain finishes. 'mask' is applied before 'enabled'. Turning 'mask' on, or turning 'enabled' on while 'mask' is on, clears the set of already-traced addresses. Omitted fields are left unchanged. Does not require paused.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "properties": {
                "enabled":       { "type": "boolean", "description": "The CPU 'Trace' checkbox." },
                "mask":          { "type": "boolean", "description": "'Enable trace mask': trace each address only the first time it executes." }
              }}
          }}
        },
        "responses": {
          "200": { "description": "The resulting state",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/TraceState" }
                   }}},
          "400": { "description": "Malformed JSON body, a non-boolean field, or no field given." },
          "503": { "$ref": "#/components/responses/NoCartridge" }
        }
      }
    },

    "/cpu/registers": {
      "get": {
        "summary": "Read CPU registers and flags",
        "operationId": "getRegisters",
        "description": "Returns all 65C816 registers and processor flags. Requires paused state.",
        "responses": {
          "200": { "description": "OK",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/CpuState" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" },
          "503": { "$ref": "#/components/responses/NoCartridge" }
        }
      },
      "put": {
        "summary": "Write CPU registers and/or flags",
        "operationId": "putRegisters",
        "description": "Sets one or more registers or flags. Omitted fields are unchanged. Flags must be nested inside a 'flags' object. Requires paused state.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": {
              "type": "object",
              "description": "Any combination of register (hex string) fields and an optional 'flags' object.",
              "properties": {
                "pc": { "type": "string" }, "a": { "type": "string" },
                "x":  { "type": "string" }, "y": { "type": "string" },
                "s":  { "type": "string" }, "d": { "type": "string" },
                "db": { "type": "string" }, "p": { "type": "string" },
                "flags": {
                  "type": "object",
                  "description": "Processor status flags to update.",
                  "properties": {
                    "e": { "type": "boolean" }, "n": { "type": "boolean" },
                    "v": { "type": "boolean" }, "m": { "type": "boolean" },
                    "x": { "type": "boolean" }, "d": { "type": "boolean" },
                    "i": { "type": "boolean" }, "z": { "type": "boolean" },
                    "c": { "type": "boolean" }
                  }
                }
              }
            }
          }}
        },
        "responses": {
          "200": { "description": "Updated state",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/CpuState" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/cpu/disassemble": {
      "get": {
        "summary": "Disassemble the current instruction",
        "operationId": "disassemble",
        "description": "Returns the single instruction at the current program counter, disassembled with the live M/X state at that PC. There is no look-ahead window — to see the next instruction, step and call again. Takes no parameters; passing 'addr' or 'lines' returns 400.",
        "responses": {
          "200": { "description": "The current instruction",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/DisassemblyLine" }
                   }}},
          "400": { "description": "The removed 'addr' or 'lines' parameter was supplied.",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/Error" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/smp/registers": {
      "get": {
        "summary": "Read SPC700 registers and flags",
        "operationId": "getSmpRegisters",
        "description": "Returns all SPC700 (S-SMP) registers (PC, A, X, Y, SP, P) and PSW flags. Requires paused state.",
        "responses": {
          "200": { "description": "OK",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/SmpState" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" },
          "503": { "$ref": "#/components/responses/NoCartridge" }
        }
      },
      "put": {
        "summary": "Write SPC700 registers and/or flags",
        "operationId": "putSmpRegisters",
        "description": "Sets one or more SPC700 registers or PSW flags. Omitted fields are unchanged. Flags must be nested inside a 'flags' object. Requires paused state.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": {
              "type": "object",
              "description": "Any combination of register (hex string) fields and an optional 'flags' object.",
              "properties": {
                "pc": { "type": "string" }, "a": { "type": "string" },
                "x":  { "type": "string" }, "y": { "type": "string" },
                "sp": { "type": "string" }, "p": { "type": "string" },
                "flags": {
                  "type": "object",
                  "description": "PSW flags to update.",
                  "properties": {
                    "n": { "type": "boolean" }, "v": { "type": "boolean" },
                    "p": { "type": "boolean" }, "b": { "type": "boolean" },
                    "h": { "type": "boolean" }, "i": { "type": "boolean" },
                    "z": { "type": "boolean" }, "c": { "type": "boolean" }
                  }
                }
              }
            }
          }}
        },
        "responses": {
          "200": { "description": "Updated state",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/SmpState" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/smp/disassemble": {
      "get": {
        "summary": "Disassemble the current SPC700 instruction",
        "operationId": "disassembleSmp",
        "description": "Returns the single instruction at the current SPC700 program counter. There is no look-ahead window — to see the next instruction, step the SMP and call again. Takes no parameters; passing 'addr' or 'lines' returns 400.",
        "responses": {
          "200": { "description": "The current SMP instruction",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/DisassemblyLine" }
                   }}},
          "400": { "description": "The unsupported 'addr' or 'lines' parameter was supplied.",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/Error" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/smp/step/into": {
      "post": {
        "summary": "Step the SPC700 into one instruction",
        "operationId": "smpStepInto",
        "description": "Executes exactly one SPC700 instruction and returns the resulting state (both cpu and smp blocks). The break lands on the next SMP instruction; the S-CPU runs freely in the meantime. Blocks until complete.",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/smp/step/over": {
      "post": {
        "summary": "Step the SPC700 over one instruction",
        "operationId": "smpStepOver",
        "description": "Executes one SPC700 instruction, stepping over CALL/PCALL/TCALL rather than entering them. Blocks until complete.",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/smp/step/out": {
      "post": {
        "summary": "Step the SPC700 out of subroutine",
        "operationId": "smpStepOut",
        "description": "Runs the SPC700 until the current subroutine returns (RET). Blocks until complete.",
        "responses": {
          "200": { "description": "Step complete",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/BreakResult" }
                   }}},
          "408": { "description": "Step timed out (30s)" }
        }
      }
    },

    "/cpu/usage": {
      "get": {
        "summary": "CPU usage map",
        "operationId": "getUsage",
        "description": "Returns per-byte execution history flags for a range of SNES addresses.",
        "parameters": [
          { "name": "addr",  "in": "query", "required": true,
            "schema": { "type": "string" }, "description": "Start SNES address in hex." },
          { "name": "count", "in": "query", "required": true,
            "schema": { "type": "integer" }, "description": "Number of bytes to return." }
        ],
        "responses": {
          "200": { "description": "Usage flags",
                   "content": { "application/json": {
                     "schema": { "type": "array",
                                 "items": { "$ref": "#/components/schemas/UsageFlagEntry" } }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/memory/{source}": {
      "get": {
        "summary": "Read memory",
        "operationId": "readMemory",
        "description": "Reads bytes from the specified memory bus. Requires paused state. Count is capped at 4096.",
        "parameters": [
          { "name": "source", "in": "path", "required": true,
            "schema": { "type": "string",
                        "enum": ["cpu","apu","apuram","dsp","vram","oam","cgram","cartrom","cartram"] } },
          { "name": "addr",  "in": "query", "required": true,
            "schema": { "type": "string" }, "description": "Start address in hex." },
          { "name": "count", "in": "query", "required": false,
            "schema": { "type": "integer", "default": 256, "maximum": 4096 } }
        ],
        "responses": {
          "200": { "description": "Memory contents",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/MemoryReadResult" }
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      },
      "put": {
        "summary": "Write memory",
        "operationId": "writeMemory",
        "description": "Writes bytes to the specified memory bus. Requires paused state. Limited to 4096 bytes per call.",
        "parameters": [
          { "name": "source", "in": "path", "required": true,
            "schema": { "type": "string",
                        "enum": ["cpu","apu","apuram","dsp","vram","oam","cgram","cartrom","cartram"] } },
          { "name": "addr", "in": "query", "required": true,
            "schema": { "type": "string" }, "description": "Start address in hex." }
        ],
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["data"],
              "properties": {
                "data": { "type": "array",
                          "items": { "type": "integer", "minimum": 0, "maximum": 255 },
                          "maxItems": 4096 }
              }}
          }}
        },
        "responses": {
          "200": { "description": "Write confirmed",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "written": { "type": "integer" },
                         "addr":    { "type": "string" }
                       }}
                   }}},
          "409": { "$ref": "#/components/responses/NotPaused" }
        }
      }
    },

    "/memory/{source}/dump": {
      "post": {
        "summary": "Dump memory to a binary file",
        "operationId": "dumpMemory",
        "description": "Writes a raw binary file containing the requested memory range on the machine running bsnes. Unlike GET /memory/{source}, there is no 4096-byte cap — use this for large regions (kilobytes or more). The file is written to the bsnes host filesystem; provide an absolute path. Requires paused state.",
        "parameters": [
          { "name": "source", "in": "path", "required": true,
            "schema": { "type": "string",
                        "enum": ["cpu","apu","apuram","dsp","vram","oam","cgram","cartrom","cartram"] } }
        ],
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["addr", "count", "path"],
              "properties": {
                "addr":  { "type": "string", "description": "Start address as a hex string.", "example": "7E8000" },
                "count": { "type": "integer", "description": "Number of bytes to dump (1–16777216).", "minimum": 1, "maximum": 16777216 },
                "path":  { "type": "string", "description": "Absolute file path on the bsnes host to write raw bytes to.", "example": "/tmp/wram_dump.bin" }
              }}
          }}
        },
        "responses": {
          "200": { "description": "File written successfully",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "source":  { "type": "string" },
                         "addr":    { "type": "string" },
                         "count":   { "type": "integer" },
                         "path":    { "type": "string" },
                         "written": { "type": "integer", "description": "Actual bytes written." }
                       }}
                   }}},
          "400": { "description": "Missing or invalid parameters, or unknown source." },
          "409": { "$ref": "#/components/responses/NotPaused" },
          "500": { "description": "Could not open the destination file for writing." }
        }
      }
    },

    "/screen/dump": {
      "post": {
        "summary": "Dump the rendered screen to a PNG file",
        "operationId": "dumpScreen",
        "description": "Writes the most recently rendered frame to a PNG file on the machine running bsnes, so a client can SEE the screen instead of inferring game state from registers and memory. The image is the native-resolution rendered screen (typically 256x224, no upscaling filter). Does not require paused state — a dump while running captures the last rendered frame. Requires a cartridge loaded and at least one frame rendered.",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": { "type": "object",
              "required": ["path"],
              "properties": {
                "path": { "type": "string", "description": "Absolute file path on the bsnes host to write the PNG to.", "example": "/render/screen.png" }
              }}
          }}
        },
        "responses": {
          "200": { "description": "PNG written successfully",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "path":   { "type": "string" },
                         "width":  { "type": "integer", "description": "Image width in pixels." },
                         "height": { "type": "integer", "description": "Image height in pixels." }
                       }}
                   }}},
          "400": { "description": "Missing or invalid 'path', or malformed JSON body." },
          "409": { "description": "No frame has been rendered yet. Run the emulator briefly, then retry." },
          "500": { "description": "Could not write the PNG to the destination path." }
        }
      }
    },

    "/breakpoints": {
      "get": {
        "summary": "List all breakpoints",
        "operationId": "listBreakpoints",
        "responses": {
          "200": { "description": "Breakpoint list",
                   "content": { "application/json": {
                     "schema": { "type": "array",
                                 "items": { "$ref": "#/components/schemas/Breakpoint" } }
                   }}}
        }
      },
      "post": {
        "summary": "Add a breakpoint",
        "operationId": "addBreakpoint",
        "requestBody": {
          "required": true,
          "content": { "application/json": {
            "schema": {
              "type": "object",
              "required": ["mode", "source"],
              "properties": {
                "addr":    { "type": "string", "description": "Hex address (default 000000)." },
                "addrEnd": { "type": "string", "description": "End of range (optional)." },
                "data":    { "type": "integer", "description": "Data condition value. -1 disables.", "default": -1 },
                "compare": { "type": "string",
                             "enum": ["Equal","NotEqual","Less","LessEqual","Greater","GreaterEqual"],
                             "default": "Equal" },
                "mode":    { "type": "array",
                             "items": { "type": "string", "enum": ["Exec","Read","Write"] },
                             "minItems": 1 },
                "source":  { "type": "string",
                             "enum": ["CPUBus","APURAM","DSP","VRAM","OAM","CGRAM","SA1Bus","SFXBus","SGBBus"] },
                "once":    { "type": "boolean", "default": false,
                             "description": "Auto-remove the breakpoint the moment it first fires (one-shot)." }
              }
            }
          }}
        },
        "responses": {
          "201": { "description": "Breakpoint created",
                   "content": { "application/json": {
                     "schema": { "$ref": "#/components/schemas/Breakpoint" }
                   }}}
        }
      },
      "delete": {
        "summary": "Clear all breakpoints, or delete those matching addr/source/mode",
        "description": "With no query params, clears every breakpoint. With addr, source and mode supplied, deletes every breakpoint whose address, source and exact mode-set match — a targeted delete that avoids index lookups. All three are required together for a filtered delete.",
        "operationId": "clearBreakpoints",
        "parameters": [
          { "name": "addr", "in": "query", "required": false,
            "schema": { "type": "string" },
            "description": "Filtered delete: hex address to match." },
          { "name": "source", "in": "query", "required": false,
            "schema": { "type": "string",
                        "enum": ["CPUBus","APURAM","DSP","VRAM","OAM","CGRAM","SA1Bus","SFXBus","SGBBus"] },
            "description": "Filtered delete: memory bus to match." },
          { "name": "mode", "in": "query", "required": false,
            "schema": { "type": "string" },
            "description": "Filtered delete: comma-separated mode-set to match exactly, e.g. 'Exec' or 'Read,Write'." }
        ],
        "responses": {
          "200": { "description": "Cleared all (no filter), or deleted matches (filtered)",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": {
                         "cleared": { "type": "integer", "description": "Present for unfiltered clear-all." },
                         "count":   { "type": "integer", "description": "Present for filtered delete: number removed." },
                         "deleted": { "type": "array", "description": "Present for filtered delete: the removed breakpoints.",
                                      "items": { "$ref": "#/components/schemas/Breakpoint" } } } }
                   }}},
          "400": { "description": "Filtered delete missing a required param or given an invalid value." },
          "404": { "description": "Filtered delete matched no breakpoint." }
        }
      }
    },

    "/breakpoints/{index}": {
      "delete": {
        "summary": "Remove a breakpoint by index",
        "operationId": "deleteBreakpoint",
        "parameters": [
          { "name": "index", "in": "path", "required": true,
            "schema": { "type": "integer" } }
        ],
        "responses": {
          "200": { "description": "Breakpoint removed",
                   "content": { "application/json": {
                     "schema": { "type": "object",
                       "properties": { "deleted": { "$ref": "#/components/schemas/Breakpoint" } } }
                   }}},
          "404": { "description": "No breakpoint at that index." }
        }
      }
    }
  }
}
)OPENAPI";
        res.status = 200;
        res.set_content(openapi, "application/json");
    });

    // ── GET /scalar ──────────────────────────────────────────────────────────
    _svr->Get("/scalar", [](const httplib::Request&, httplib::Response& res) {
        static const std::string html = R"(<!DOCTYPE html>
<html>
<head>
  <title>bsnes-plus Debug API</title>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
</head>
<body>
  <script id="api-reference" data-url="/openapi.json"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
</body>
</html>)";
        res.status = 200;
        res.set_content(html, "text/html");
    });

} // end setupRoutes()
