// The file-safety code on macOS, driven on any system: platform "darwin" with
// fake lsof/ps output in the real programs' formats.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { itOnUnix } = require("../helpers/platforms");

const kMiB = 1024 * 1024;
const kHourMs = 60 * 60_000;
const uid = process.getuid?.() ?? 0;

let base;
beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "macos-files-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true, force: true });
});

const writeFile = (file, mib = 0.01, ageMs = 2 * kHourMs) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(Math.max(1, Math.round(mib * kMiB)), 7));
  const at = new Date(Date.now() - ageMs);
  fs.utimesSync(file, at, at);
  return file;
};

// `lsof -F pcftDsikn0`: NUL ends a field, a newline ends a record set.
const set = (fields) => fields.map((field) => `${field}\0`).join("") + "\n";
const openRecord = ({ file, fd = "3", name = file, links = 1 }) => {
  const stat = file && fs.existsSync(file) ? fs.statSync(file) : null;
  return set([`f${fd}`, "tREG", ...(stat ? [`D0x${stat.dev.toString(16)}`, `i${stat.ino}`, `s${stat.size}`] : []), `k${links}`, `n${name}`]);
};
const lsofText = (records = [], pid = 4242) =>
  set([`p${process.pid}`, "cnode"]) + set([`p${pid}`, "cpython3"]) + records.map(openRecord).join("");

const fakeRun = (records, { ps = "" } = {}) => (file) => {
  if (file === "/usr/sbin/lsof") return lsofText(typeof records === "function" ? records() : records);
  if (file === "/bin/ps") return ps;
  throw new Error(`unexpected program ${file}`);
};
const timedOut = () => {
  throw Object.assign(new Error("spawnSync /usr/sbin/lsof ETIMEDOUT"), { code: "ETIMEDOUT" });
};

describe("macOS: lsof readings", () => {
  const darwin = () => require("../../lib/server/utils/darwin-files");

  it("is unknown when lsof fails, times out or does not list this process", () => {
    const { readOpenRecordsSync } = darwin();
    expect(readOpenRecordsSync({ run: timedOut })).toBeNull();
    expect(readOpenRecordsSync({ run: () => "" })).toBeNull();
    expect(readOpenRecordsSync({ run: () => set(["p1", "claunchd"]) })).toBeNull();
    expect(readOpenRecordsSync({ run: fakeRun([]) })).toEqual([]);
  });

  itOnUnix("reads lsof output, which has POSIX paths")("scans the temp folder's holders, whatever the letter case lsof prints", () => {
    const { scanTmpHolders } = require("../../lib/server/disk-space/temp-dir-watch");
    const held = writeFile(path.join(base, "held.bin"));
    const run = fakeRun([{ file: held, name: held.toUpperCase().replace(/HELD\.BIN$/, "held.bin") }], { ps: "  4242 python3 job.py --password=hunter2xyz\n" });
    const scan = scanTmpHolders(base, { platform: "darwin", run });
    expect(scan.complete).toBe(true);
    expect(scan.holders).toMatchObject([{ pid: 4242, path: held, kind: "open" }]);
    expect(scan.holders[0].command).toContain("job.py");
    expect(scan.holders[0].command).not.toContain("hunter2xyz");
    expect(scanTmpHolders(base, { platform: "darwin", run: timedOut })).toBeNull();
  });
});

describe("macOS: /tmp watch", () => {
  let real;
  let link;
  let data;
  beforeEach(() => {
    real = path.join(base, "private-tmp");
    link = path.join(base, "tmp");
    data = path.join(base, "data");
    fs.mkdirSync(real);
    fs.mkdirSync(data);
    fs.symlinkSync(real, link);
  });

  const createWatch = (overrides = {}) => {
    const { createTmpWatch } = require("../../lib/server/disk-space/temp-dir-watch");
    const logEvent = vi.fn();
    const notify = vi.fn(async () => ({ ok: true }));
    const watch = createTmpWatch({
      env: {},
      platform: "darwin",
      tmpPath: link,
      alertBytes: kMiB,
      evictBytes: 2 * kMiB,
      evictEnabled: true,
      evictRoot: data,
      protectedPaths: [],
      readStatfs: () => ({ ownMount: false, sizeBytes: 500 * 1024 * kMiB, usedBytes: 0 }),
      runCommand: fakeRun([]),
      logEvent,
      notify,
      ...overrides,
    });
    return { watch, notify, events: () => logEvent.mock.calls.map((call) => call[3]) };
  };
  const exists = (name) => fs.existsSync(path.join(real, name));

  it("walks the folder behind the /tmp link and evicts this account's unheld files", async () => {
    writeFile(path.join(real, "old.bin"), 3);
    const held = writeFile(path.join(real, "held.bin"), 0.5);
    const { watch, events } = createWatch({ runCommand: fakeRun([{ file: held }]) });
    await watch.tick();
    expect(watch.getSnapshot().source).toBe("du");
    expect(exists("old.bin")).toBe(false);
    expect(exists("held.bin")).toBe(true);
    expect(events().filter((event) => event.kind === "tmp_evicted")).toHaveLength(1);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("keeps a folder whose file is open under a name lsof spells differently", async () => {
    const file = writeFile(path.join(real, "job", "out.log"), 3);
    const { watch } = createWatch({ runCommand: fakeRun([{ file, name: "/elsewhere/\\xc3\\xa9" }]) });
    await watch.tick();
    expect(exists("job/out.log")).toBe(true);
  });

  it("deletes nothing when lsof times out, and says open files are unknown", async () => {
    writeFile(path.join(real, "old.bin"), 3);
    const { watch, events, notify } = createWatch({ runCommand: timedOut });
    await watch.tick();
    expect(exists("old.bin")).toBe(true);
    expect(events()).toContainEqual(expect.objectContaining({ kind: "tmp_evict_skipped", reason: "open_files_unknown" }));
    expect(notify.mock.calls[0][0]).toContain("unknown: left alone");
    expect(notify.mock.calls[0][0]).not.toContain("no process has it open");
  });

  it("never evicts another account's entries or macOS's own", async () => {
    writeFile(path.join(real, "theirs", "blob"), 3);
    const other = createWatch({ uid: uid + 1 });
    await other.watch.tick();
    expect(exists("theirs/blob")).toBe(true);
    expect(other.events().map((event) => event.kind)).not.toContain("tmp_evicted");

    writeFile(path.join(real, "com.apple.launchd.AbC", "blob"), 3);
    await createWatch().watch.tick();
    expect(exists("com.apple.launchd.AbC/blob")).toBe(true);
    expect(exists("theirs/blob")).toBe(false);
  });

  it("protects a folder named through the link", async () => {
    writeFile(path.join(real, "keep", "blob"), 3);
    await createWatch({ protectedPaths: [path.join(link, "keep")] }).watch.tick();
    expect(exists("keep/blob")).toBe(true);
  });

  it("stays idle on a shared disk while eviction is off", async () => {
    const { watch, notify } = createWatch({ evictEnabled: false });
    writeFile(path.join(real, "old.bin"), 3);
    await watch.tick();
    expect(watch.getSnapshot().source).toBe("none");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("macOS: snapshot sweep", () => {
  const sweep = (runCommand) => {
    const { sweepAbandonedSnapshotCopies } = require("../../lib/server/openclaw-snapshot-sweep");
    return sweepAbandonedSnapshotCopies({ env: { HOME: base }, platform: "darwin", runCommand, logger: { log: () => {} } });
  };
  const staged = () => writeFile(path.join(base, ".cache", "openclaw", "openclaw-sqlite-readonly-v2-AbC123", "copy.tmp"));

  it("keeps a copy that is open and removes it once nothing holds it", () => {
    const file = staged();
    expect(sweep(fakeRun([{ file, name: "/spelled/otherwise" }]))).toMatchObject({ held: 1, removed: 0 });
    expect(fs.existsSync(file)).toBe(true);
    expect(sweep(fakeRun([]))).toMatchObject({ removed: 1 });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("removes nothing when lsof fails", () => {
    const file = staged();
    expect(sweep(timedOut)).toMatchObject({ unverified: 1, removed: 0 });
    expect(fs.existsSync(file)).toBe(true);
  });
});

describe("macOS: process start", () => {
  const ps = (line) => () => line;
  const kLine = "Ss   Fri Jan  1 12:00:00 2027    \n";
  const kSeconds = Date.UTC(2027, 0, 1, 12) / 1000;

  it("reads a lock holder's start from ps", () => {
    const { readProcStartTicks } = require("../../lib/server/utils/safe-file");
    expect(readProcStartTicks(4242, fs, { platform: "darwin", run: ps(kLine) })).toBe(kSeconds);
    expect(readProcStartTicks(4242, fs, { platform: "darwin", run: timedOut })).toBeNull();
  });

  it("reads a sidecar's start from ps, and null for a zombie or a failed reading", () => {
    const { readProcStartTime } = require("../../lib/server/sidecars");
    const read = (run) => readProcStartTime(4242, fs.readFileSync, { platform: "darwin", run });
    expect(read(ps(kLine))).toBe(String(kSeconds));
    expect(read(ps("Z    Fri Jan  1 12:00:00 2027\n"))).toBeNull();
    expect(read(timedOut)).toBeNull();
  });
});

describe("Windows: writeFileAtomic", () => {
  it("flushes its temp file through a handle Windows accepts", () => {
    const { writeFileAtomic } = require("../../lib/server/utils/safe-file");
    const writable = new Set();
    const fsModule = {
      ...fs,
      openSync: (target, flags, mode) => {
        const fd = fs.openSync(target, flags, mode);
        if (typeof flags === "number" && flags & fs.constants.O_RDWR) writable.add(fd);
        else writable.delete(fd);
        return fd;
      },
      fsyncSync: (fd) => {
        if (!writable.has(fd) && fs.fstatSync(fd).isFile()) throw Object.assign(new Error("EPERM: fsync"), { code: "EPERM" });
        fs.fsyncSync(fd);
      },
    };
    const target = path.join(base, "state.json");
    writeFileAtomic(target, "{}\n", { fsModule, platform: "win32" });
    expect(fs.readFileSync(target, "utf8")).toBe("{}\n");
  });
});

describe("macOS: guest file pickup", () => {
  const kNoFollowAny = 0x20000000;
  const kMember = "mfedcba9876543210";
  let scratch;
  beforeEach(() => {
    scratch = path.join(base, "m", kMember, "tmp");
    fs.mkdirSync(scratch, { recursive: true });
  });
  const pick = (filePath, fsModule = fs) => {
    const { pickupScratchFile } = require("../../lib/server/guest-writes/files");
    return pickupScratchFile({ filePath, scratchRoot: path.join(base, "m"), memberSlug: kMember, memberUid: uid, maxBytes: 1024, fsModule, platform: "darwin", procFdDir: path.join(base, "no-proc") });
  };

  itOnUnix("opening without following symlinks needs Linux or macOS")("reads a plain file without /proc, refusing symlinks in the whole path", () => {
    const file = path.join(scratch, "sub", "notes.txt");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "hello");
    const openSync = vi.fn(fs.openSync);
    expect(pick(file, { ...fs, openSync })).toMatchObject({ size: 5 });
    const flags = openSync.mock.calls[0][1];
    expect(flags & kNoFollowAny).toBe(kNoFollowAny);
  });

  itOnUnix("opening without following symlinks needs Linux or macOS")("refuses a parent folder swapped for a symlink around the open", () => {
    const sub = path.join(scratch, "sub");
    const elsewhere = path.join(base, "elsewhere");
    fs.mkdirSync(sub);
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(sub, "f.txt"), "mine");
    fs.writeFileSync(path.join(elsewhere, "f.txt"), "outside");
    const openSync = (target, flags) => {
      fs.renameSync(sub, `${sub}-real`);
      fs.symlinkSync(elsewhere, sub);
      return fs.openSync(target, flags);
    };
    // A Mac's kernel refuses the open itself; elsewhere the check after it does.
    const detail = process.platform === "darwin" ? "open_failed" : "swapped";
    expect(() => pick(path.join(sub, "f.txt"), { ...fs, openSync })).toThrow(expect.objectContaining({ code: "guest_file_refused", detail }));
  });

  it("refuses a symlinked folder inside scratch", () => {
    fs.mkdirSync(path.join(scratch, "real"));
    fs.writeFileSync(path.join(scratch, "real", "f.txt"), "x");
    fs.symlinkSync(path.join(scratch, "real"), path.join(scratch, "alias"));
    expect(() => pick(path.join(scratch, "alias", "f.txt"))).toThrow(expect.objectContaining({ code: "guest_file_refused" }));
  });
});

describe("macOS: other readings", () => {
  itOnUnix("needs process.getuid")("opens the OpenClaw state dir refusing symlinks in the whole path", () => {
    const { prepareOpenclawStateDirModes } = require("../../lib/server/openclaw-state-dir-modes");
    const state = path.join(base, ".openclaw");
    fs.mkdirSync(state);
    fs.chmodSync(state, 0o2700);
    const openSync = vi.fn(fs.openSync);
    prepareOpenclawStateDirModes({ openclawDir: state, platform: "darwin", fsModule: { ...fs, openSync }, logger: {} });
    expect(openSync.mock.calls[0][1] & 0x20000000).toBe(0x20000000);
    expect(fs.statSync(state).mode & 0o2000).toBe(0);
  });

  itOnUnix("reads lsof output, which has POSIX paths")("reports open files from lsof, and unavailable when lsof fails", async () => {
    const { createDiskReader } = require("../../lib/server/box-status/disk");
    const file = writeFile(path.join(base, "state", "db.sqlite"));
    const read = (runCommand) =>
      createDiskReader({
        resolveStateDir: () => path.join(base, "state"),
        resolveEnv: () => ({ HOME: base }),
        readVolumes: () => [],
        census: async () => null,
        platform: "darwin",
        runCommand,
      }).read({ openUnder: path.join(base, "state") });
    expect((await read(fakeRun([{ file, links: 0 }]))).openFiles).toMatchObject({
      status: "partial",
      reason: "own_processes_only",
      processes: [{ pid: 4242, comm: "python3", files: 1, deleted: 1 }],
    });
    expect((await read(timedOut)).openFiles).toMatchObject({ status: "unavailable", reason: "lsof_failed" });
  });

  it("reads mount points from macOS mount output", async () => {
    const { readSystemMountPoints } = await import("../../scripts/dev/rehearse-openclaw-pin.mjs");
    const output = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk5s1 on /Volumes/My Disk (apfs, local)",
      "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
    ].join("\n");
    const mac = { existsSync: () => true };
    const points = readSystemMountPoints(mac, { platform: "darwin", runMount: () => output });
    expect([...points]).toEqual(["/", "/dev", "/Volumes/My Disk", "/System/Volumes/Data/home"]);
    expect(readSystemMountPoints(mac, { platform: "darwin", runMount: timedOut })).toBeNull();
    expect(readSystemMountPoints(mac, { platform: "darwin", runMount: () => "" })).toBeNull();
  });

  it("roots a test run's temp folder at /tmp's real path, short enough for sockets", async () => {
    const { resolveRunTmpPlace } = await import("../setup-tmpdir.js");
    const realpath = (target) => (target === "/tmp" ? "/private/tmp" : target);
    const place = resolveRunTmpPlace({ platform: "darwin", tmpdir: "/var/folders/xx/long/T", realpath });
    expect(place.root).toBe("/private/tmp");
    expect(`${place.root}/${place.prefix}XXXXXX`.length).toBeLessThan(30);
    expect(resolveRunTmpPlace({ platform: "linux", tmpdir: "/tmp", realpath }).prefix).toBe("alphaclaw-vitest-run-");
  });
});
