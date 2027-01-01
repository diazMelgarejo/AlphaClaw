// macOS has no /proc: the same readers over realistic `ps`, `sysctl`, `lsof`
// and `vm_stat` output, on any machine (the platform and the runner are passed).
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const mac = require("../../lib/server/utils/mac-processes");
const identityModule = require("../../lib/server/gateway-memory/process-identity");
const gatewayIdentity = require("../../lib/server/gateway-identity");
const lockContention = require("../../lib/server/openclaw-lock-contention");
const { createGatewayProcessCollector } = require("../../lib/server/gateway-memory/process-snapshot");
const { createProcessPssSampler } = require("../../lib/server/gateway-memory/process-pss");
const { startGatewayTelemetryPreload } = require("../../lib/server/gateway-memory/telemetry-preload");
const { createServerPidfile } = require("../../lib/server/server-pidfile");
const { getSystemResources, getProcessTreeUsage, resetProcessTreeMemoForTests } =
  require("../../lib/server/system-resources");

const kEntry = "/opt/fixture/node_modules/openclaw/openclaw.mjs";
const kLstart = "Fri Jan  1 10:00:00 2027";
const kStart = String(Date.UTC(2027, 0, 1, 10, 0, 0) / 1000);
const line = (pid, ppid, pgid, rssKb, command, stat = "S", lstart = kLstart) =>
  `${String(pid).padStart(5)} ${String(ppid).padStart(5)} ${String(pgid).padStart(5)}   501 ${String(rssKb).padStart(6)} ${stat.padEnd(4)} ${lstart} ${command}`;
const kPs = [
  line(1, 0, 1, 1024, "/sbin/launchd", "Ss"),
  line(700, 1, 700, 51200, "openclaw"),
  line(701, 700, 700, 307200, `/opt/homebrew/bin/node ${kEntry} gateway run`),
  line(702, 701, 700, 20480, "/bin/sh -c node /opt/fixture/node_modules/openclaw/openclaw.mjs status"),
  line(703, 1, 703, 0, "<defunct>", "Z"),
  line(704, 1, 704, 4096, "alphaclaw start"),
].join("\n");

const kBootUuid = "1A2B3C4D-1111-2222-3333-444455556666";
const makeRunner = ({ ps = kPs, lsof = "p701\nf23\n", vmStat, fail = [] } = {}) =>
  vi.fn((file) => {
    const name = path.basename(file);
    if (fail.includes(name)) throw new Error(`${name} failed`);
    if (name === "ps") return `${ps}\n`;
    if (name === "sysctl") return `${kBootUuid}\n`;
    if (name === "lsof") return lsof;
    return vmStat;
  });
const darwin = (runner = makeRunner()) => ({ platform: "darwin", runner });

describe("macOS process table", () => {
  it("parses pid, parent, group, uid, resident memory, state, start time and command", () => {
    expect(mac.parsePsTable(kPs).get(701)).toEqual({
      pid: 701, parentPid: 700, pgrp: 700, uid: 501, rssBytes: 307200 * 1024, state: "S",
      startSeconds: Number(kStart), command: `/opt/homebrew/bin/node ${kEntry} gateway run`,
    });
    expect(mac.parsePsTable("garbage\n").size).toBe(0);
  });

  it("reads the table once for many pids and once more for one it does not know", () => {
    const runner = makeRunner();
    expect(gatewayIdentity.listProcessTree(700, { runner, platform: "darwin" })).toEqual([700, 701, 702]);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(identityModule.getProcessIdentity(999, darwin(runner))).toBeNull();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[0][0]).toBe("/bin/ps");
  });

  it("cuts inline code off a command line and never names a fragment of an argument", () => {
    expect(mac.macArgv("node -e process.exit() /x/openclaw/openclaw.mjs")).toEqual(["node"]);
    expect(mac.macArgv("/bin/sh -c openclaw gateway run")).toEqual(["/bin/sh"]);
    const runner = makeRunner({ ps: line(800, 1, 800, 10, "node --token abc def") });
    expect(gatewayIdentity.describeProcessCommand(800, darwin(runner))).toBe("node");
    expect(gatewayIdentity.describeProcessCommand(701, darwin())).toBe("node openclaw.mjs");
  });
});

describe("macOS process identity", () => {
  it("is pid plus start time, and the boot session uuid", () => {
    expect(identityModule.getProcessIdentity(701, darwin())).toEqual({ pid: 701, startTicks: kStart });
    expect(identityModule.getLinuxBootId(darwin())).toBe(kBootUuid.toLowerCase());
    expect(identityModule.getProcessIdentity(701, darwin(makeRunner({ fail: ["ps"] })))).toBeNull();
    expect(identityModule.getLinuxBootId(darwin(makeRunner({ fail: ["sysctl"] })))).toBeNull();
  });

  it("answers the stop ladder: alive, reused pid, zombie, gone and unknown", () => {
    const kill = () => {};
    const verdict = (pid, ticks, options = darwin()) =>
      gatewayIdentity.resolveProcessVerdict(pid, ticks, { kill, ...options }).verdict;
    expect(verdict(701, Number(kStart))).toBe("alive");
    expect(verdict(701, Number(kStart) - 5)).toBe("gone");
    expect(verdict(703, Number(kStart))).toBe("gone");
    expect(verdict(999, null)).toBe("unknown");
    expect(verdict(701, Number(kStart), darwin(makeRunner({ fail: ["ps"] })))).toBe("unknown");
  });

  it("finds the group, the OpenClaw programs and the port holder", () => {
    const options = darwin();
    expect(gatewayIdentity.readProcessGroupId(701, options)).toBe(700);
    expect(gatewayIdentity.listProcessGroupMembers(700, options)).toEqual([700, 701, 702]);
    expect(gatewayIdentity.isOpenclawProgramPid(701, options)).toBe(true);
    expect(gatewayIdentity.isOpenclawProgramPid(702, options)).toBe(false);
    expect(gatewayIdentity.findPortListeners(18789, options)).toEqual({ complete: true, pids: [701] });
    expect(gatewayIdentity.findPortListeners(18789, darwin(makeRunner({ fail: ["lsof"] }))))
      .toEqual({ complete: false, pids: [] });
    expect(lockContention.listLiveOpenclawProcesses({ ...options, selfPid: 704,
      match: lockContention.isServingGatewayArgv }).map((entry) => entry.pid)).toEqual([701]);
  });
});

describe("macOS gateway memory", () => {
  it("samples the gateway tree by resident memory, with no PSS claimed", () => {
    const collector = createGatewayProcessCollector({ ...darwin(), monotonicNowFn: () => 0 });
    const sample = collector.getSnapshot({ rootPid: 700, workerPid: 701, rootSource: "serving_root", nowMs: 1 });
    expect(sample).toMatchObject({ status: "fresh", root: { pid: 700, startTicks: kStart },
      worker: { pid: 701, startTicks: kStart }, workerRssBytes: 307200 * 1024,
      groupRssBytes: (51200 + 307200 + 20480) * 1024, childCount: 1,
      pss: { status: "unavailable", reason: "unsupported", pssBytes: null } });
    expect(createProcessPssSampler({ platform: "darwin" }).read(sample, [{}]).reason).toBe("unsupported");
  });

  it("says unavailable, not zero, when the table cannot be read", () => {
    const collector = createGatewayProcessCollector({ ...darwin(makeRunner({ fail: ["ps"] })) });
    expect(collector.getSnapshot({ rootPid: 700, nowMs: 1 }))
      .toMatchObject({ status: "unavailable", groupRssBytes: null, workerRssBytes: null });
  });

  it("starts the in-gateway sampler, keeping the bootstrap for a launcher on macOS", () => {
    const stripOwnOptions = vi.fn();
    const startSampler = vi.fn(() => ({ stop: vi.fn() }));
    let tick;
    startGatewayTelemetryPreload({ mainThread: true, stripOwnOptions, startSampler, globalImpl: {},
      processImpl: { title: "node", platform: "darwin", env: {} },
      setIntervalImpl: (callback) => { tick = callback; return { unref() {} }; }, clearIntervalImpl: vi.fn() });
    expect(stripOwnOptions).not.toHaveBeenCalled();
    expect(tick).toBeTypeOf("function");
  });

  it("sums a process subtree from the table", () => {
    resetProcessTreeMemoForTests();
    const spy = vi.spyOn(fs, "readdirSync").mockImplementation(() => { throw new Error("no /proc"); });
    try {
      expect(getProcessTreeUsage(700, darwin())).toEqual({ rssBytes: (51200 + 307200 + 20480) * 1024 });
    } finally {
      spy.mockRestore();
    }
  });

  it("reports vm_stat's used memory for a Mac host, and unknown when it cannot", () => {
      const vmStat = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free:  10.\n" +
        "Pages wired down:  100.\nPages purgeable:  20.\nAnonymous pages:  200.\nPages occupied by compressor:  30.\n";
      const read = (runner) => {
        const realRead = fs.readFileSync;
        const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
          if (/^\/(sys|proc)\//.test(String(file))) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return realRead(file, ...rest);
        });
        try { return getSystemResources(darwin(runner)).memory; } finally { spy.mockRestore(); }
      };
      expect(read(makeRunner({ vmStat }))).toMatchObject({ usedBytes: 310 * 16384, totalBytes: os.totalmem() });
      expect(read(makeRunner({ fail: ["vm_stat"] }))).toMatchObject({ usedBytes: null, percent: null });
    });
});

describe("macOS server pidfile", () => {
  it("records and corroborates the owner's start time", () => {
    const managedDir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-pidfile-"));
    const runner = makeRunner({ ps: `${kPs}\n${line(process.pid, 1, process.pid, 10, "alphaclaw start")}` });
    try {
      const store = createServerPidfile({ managedDir, ...darwin(runner), killFn: () => {} });
      store.writeServerPid();
      expect(JSON.parse(fs.readFileSync(store.serverPidPath, "utf8")))
        .toMatchObject({ startTicks: Number(kStart), containerStartTicks: Number(kStart) });
      fs.writeFileSync(store.serverPidPath, JSON.stringify({ pid: 704, at: 1, startTicks: Number(kStart) }));
      expect(store.readLiveServerPidEvidence()).toEqual({ pid: 704, corroborated: true });
      fs.writeFileSync(store.serverPidPath, JSON.stringify({ pid: 704, at: 1, startTicks: 5 }));
      expect(store.readLiveServerPidEvidence()).toBeNull();
    } finally {
      fs.rmSync(managedDir, { recursive: true, force: true });
    }
  });
});
