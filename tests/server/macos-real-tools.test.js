// The macOS readings against the real lsof, ps, mount and kernel. The other
// macOS tests use recorded output, which cannot show that this Mac still
// prints it, or that lsof succeeds without root.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const darwin = require("../../lib/server/utils/darwin-files");
const mac = require("../../lib/server/utils/mac-processes");
const { createGatewayProcessCollector } = require("../../lib/server/gateway-memory/process-snapshot");
const { getProcessIdentity } = require("../../lib/server/gateway-memory/process-identity");

const describeDarwin = describe.runIf(process.platform === "darwin");

describeDarwin("macOS: real tools", () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "real-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finds a file this process holds open, by name and by inode, until it is closed", async () => {
    const file = path.join(dir, "Held é.bin");
    const fd = fs.openSync(file, "w+");
    try {
      const records = darwin.readOpenRecordsSync();
      expect(records).not.toBeNull();
      expect(darwin.holdsInode(dir, darwin.heldInodes(records))).toBe(true);
      const { ino, dev } = fs.fstatSync(fd);
      const record = records.find((entry) => entry.ino === ino && entry.pid === process.pid);
      expect(record).toMatchObject({ dev, links: 1, fd: String(fd) });
    } finally {
      fs.closeSync(fd);
    }
    const after = await darwin.readOpenRecords();
    expect(after).not.toBeNull();
    expect(darwin.holdsInode(dir, darwin.heldInodes(after))).toBe(false);
  });

  it("keeps a setgid bit in the test run's temp folder", () => {
    fs.chmodSync(dir, 0o2775);
    expect(fs.statSync(dir).mode & 0o7777).toBe(0o2775);
  });

  it("reports a deleted file that is still open", () => {
    const file = path.join(dir, "gone.bin");
    const fd = fs.openSync(file, "w+");
    try {
      fs.writeSync(fd, Buffer.alloc(4096));
      const { ino } = fs.fstatSync(fd);
      fs.rmSync(file);
      const record = (darwin.readOpenRecordsSync() ?? []).find((entry) => entry.ino === ino && entry.pid === process.pid);
      expect(record?.links).toBe(0);
    } finally {
      fs.closeSync(fd);
    }
  });

  it("refuses a symlink anywhere in the path, and opens a plain one", () => {
    const real = path.join(dir, "real");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "file"), "x");
    fs.symlinkSync(real, path.join(dir, "link"));
    const flags = fs.constants.O_RDONLY | darwin.kNoFollowAny;
    fs.closeSync(fs.openSync(path.join(real, "file"), flags));
    expect(() => fs.openSync(path.join(dir, "link", "file"), flags)).toThrow(/ELOOP/);
  });

  it("reads the same start time for a live process twice, and nothing once it ended", async () => {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    try {
      const first = darwin.readProcessStart(child.pid);
      expect(Math.abs(first.startSeconds * 1000 - Date.now())).toBeLessThan(15_000);
      expect(darwin.readProcessStart(child.pid)).toMatchObject({ startSeconds: first.startSeconds });
    } finally {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await ended;
    }
    expect(darwin.readProcessStart(child.pid)).toBeNull();
  });

  it("finds this process in the ps table, with the same start time both readers use", () => {
    const { row } = mac.readMacProcess(process.pid);
    expect(row).toMatchObject({ pid: process.pid, parentPid: process.ppid, uid: process.getuid() });
    expect(row.rssBytes).toBeGreaterThan(10 * 1024 * 1024);
    expect(row.command).not.toBe("");
    expect(darwin.readProcessStart(process.pid).startSeconds).toBe(row.startSeconds);
  });

  it("reads the boot id and the memory in use", () => {
    expect(mac.readMacBootId()).toMatch(/^[0-9a-f-]{36}$/);
    const used = mac.readMacUsedMemoryBytes();
    expect(used).toBeGreaterThan(100 * 1024 * 1024);
    expect(used).toBeLessThanOrEqual(os.totalmem());
  });

  it("finds the process that listens on a port", async () => {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      expect(mac.findMacPortListeners(server.address().port)).toEqual({ complete: true, pids: [process.pid] });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("measures the memory of a running process tree", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000); console.log('up')"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise((resolve) => child.stdout.once("data", resolve));
      expect(getProcessIdentity(child.pid)).toMatchObject({ pid: child.pid });
      const table = mac.readMacProcessTable({ maxAgeMs: 0 });
      expect(table.get(child.pid)).toMatchObject({ parentPid: process.pid });
      expect(table.get(child.pid).rssBytes).toBeGreaterThan(5 * 1024 * 1024);
      const snapshot = createGatewayProcessCollector().getSnapshot({ rootPid: child.pid });
      expect(snapshot.groupRssBytes).toBeGreaterThan(5 * 1024 * 1024);
    } finally {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await ended;
    }
  });
});
