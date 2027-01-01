// macOS has no /proc: every process reading the server needs there goes through
// this module. One /bin/ps call reads the whole table and is shared for a short
// time, so polling never starts a process per pid.
//
// Two limits callers must keep in mind:
//   - ps prints a command line without argument boundaries, so `argv` here is a
//     whitespace split, never the exact argv. Match only known entry paths.
//   - identity is pid plus start time, and lstart has a resolution of ONE
//     second: a pid reused within the second its predecessor started cannot be
//     told apart (macOS hands out pids in sequence, so that needs a full wrap).
// Every reader answers null when it cannot read: unknown, never "not running".
const fs = require("node:fs");

const kPsPath = "/bin/ps";
const kPsArgs = ["-axww", "-o", "pid=,ppid=,pgid=,uid=,rss=,stat=,lstart=,command="];
const kSysctlPath = "/usr/sbin/sysctl";
const kLsofPath = "/usr/sbin/lsof";
const kVmStatPath = "/usr/bin/vm_stat";
const kTimeoutMs = 2000;
const kTableMaxAgeMs = 1000;
const kVerdictMaxAgeMs = 250;
const kMemoryMaxAgeMs = 5000;
const kMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const kRow = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\d+)\s+(\S+)\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d\d):(\d\d):(\d\d)\s+(\d{4})(?:\s+(.*))?$/;

// TZ=UTC0 makes lstart the same text for every reader, whatever its own zone:
// the gateway's telemetry and the server must derive one identity.
const runMacCommand = (file, args) =>
  require("node:child_process").execFileSync(file, args, {
    encoding: "utf8",
    timeout: kTimeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
    env: { LC_ALL: "C", TZ: "UTC0" },
  });

// A caller that hands in its own fsModule is handing in a /proc view.
const processPlatform = (fsModule = fs) => (fsModule === fs ? process.platform : "linux");

const parsePsTable = (text) => {
  const table = new Map();
  for (const line of String(text || "").split("\n")) {
    const match = kRow.exec(line);
    if (!match) continue;
    const [, pid, ppid, pgid, uid, rss, stat, month, day, hour, minute, second, year, command = ""] = match;
    const monthIndex = kMonths.indexOf(month);
    if (monthIndex < 0 || !Number(pid)) continue;
    table.set(Number(pid), {
      pid: Number(pid),
      parentPid: Number(ppid),
      pgrp: Number(pgid) > 0 ? Number(pgid) : null,
      uid: Number(uid),
      rssBytes: Number(rss) * 1024,
      state: stat[0],
      startSeconds: Date.UTC(Number(year), monthIndex, Number(day), Number(hour), Number(minute), Number(second)) / 1000,
      command: command.trim(),
    });
  }
  return table;
};

const tableCache = new WeakMap();
const readMacProcessTable = ({ runner = runMacCommand, maxAgeMs = kTableMaxAgeMs, nowFn = Date.now } = {}) => {
  const now = nowFn();
  const cached = tableCache.get(runner);
  if (cached && now >= cached.atMs && now - cached.atMs < maxAgeMs) return cached.table;
  let table = null;
  try {
    const parsed = parsePsTable(runner(kPsPath, kPsArgs));
    if (parsed.size) table = parsed;
  } catch {}
  tableCache.set(runner, { atMs: now, table });
  return table;
};

// { table, row }: a pid the cached table does not know forces one fresh read, so
// a just-spawned process is never reported missing. table null = unknown.
const readMacProcess = (pid, options = {}) => {
  let table = readMacProcessTable(options);
  if (table && !table.has(pid)) table = readMacProcessTable({ ...options, maxAgeMs: 0 });
  return { table, row: table?.get(pid) ?? null };
};

// The /proc/<pid>/stat answer for one pid, from a table young enough to base a
// signal decision on. An unreadable table is never "no such process".
const readMacStatResult = (pid, { runner } = {}) => {
  const { table, row } = readMacProcess(pid, { runner, maxAgeMs: kVerdictMaxAgeMs });
  if (!row) return { stat: null, errorCode: table ? "ENOENT" : "EPSFAILED" };
  return { stat: { state: row.state, dead: row.state === "Z", parentPid: row.parentPid,
    pgrp: row.pgrp, startTicks: row.startSeconds }, errorCode: null };
};

// The whitespace split of a command line. Inline code (`node -e`, `sh -c`) is
// cut off: its words are not arguments and must not be read as a script path.
const macArgv = (command) => {
  const tokens = String(command || "").split(/\s+/).filter(Boolean);
  if (!/(^|\/)(node(js)?|bun|deno|tsx|(ba|da|a|z|k|mk)?sh)\d*$/i.test(tokens[0] || "")) return tokens;
  for (let i = 1; i < tokens.length && tokens[i].startsWith("-"); i += 1) {
    if (["-c", "-e", "-p", "--eval", "--print"].includes(tokens[i])) return tokens.slice(0, i);
  }
  return tokens;
};

const bootIds = new WeakMap();
const readMacBootId = ({ runner = runMacCommand } = {}) => {
  if (bootIds.has(runner)) return bootIds.get(runner);
  try {
    const value = String(runner(kSysctlPath, ["-n", "kern.bootsessionuuid"])).trim().toLowerCase();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) return null;
    bootIds.set(runner, value);
    return value;
  } catch {
    return null;
  }
};

// Pids listening on a TCP port. lsof exits 1 both for "no listener" and for
// one it may not see (another user's), so an empty answer is never complete.
const findMacPortListeners = (port, { runner = runMacCommand } = {}) => {
  try {
    const output = String(runner(kLsofPath, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fp"]));
    const pids = [...new Set([...output.matchAll(/^p(\d+)$/gm)].map((match) => Number(match[1])))];
    return { complete: pids.length > 0, pids: pids.sort((a, b) => a - b) };
  } catch {
    return { complete: false, pids: [] };
  }
};

// Memory in use the way Activity Monitor counts it: app (anonymous less
// purgeable), wired and compressed. The kernel's "free" figure leaves out the
// reclaimable file cache and reads as full on a healthy Mac.
const memoryCache = new WeakMap();
const readMacUsedMemoryBytes = ({ runner = runMacCommand, maxAgeMs = kMemoryMaxAgeMs, nowFn = Date.now } = {}) => {
  const now = nowFn();
  const cached = memoryCache.get(runner);
  if (cached && now >= cached.atMs && now - cached.atMs < maxAgeMs) return cached.bytes;
  let bytes = null;
  try {
    const text = String(runner(kVmStatPath, []));
    const number = (pattern) => Number(pattern.exec(text)?.[1] ?? NaN);
    const pageSize = number(/page size of (\d+) bytes/);
    const pages = number(/^Anonymous pages:\s+(\d+)\./m) - number(/^Pages purgeable:\s+(\d+)\./m) +
      number(/^Pages wired down:\s+(\d+)\./m) + number(/^Pages occupied by compressor:\s+(\d+)\./m);
    const total = pages * pageSize;
    if (Number.isSafeInteger(total) && total > 0) bytes = total;
  } catch {}
  memoryCache.set(runner, { atMs: now, bytes });
  return bytes;
};

module.exports = {
  processPlatform,
  parsePsTable,
  readMacProcessTable,
  readMacProcess,
  readMacStatResult,
  macArgv,
  readMacBootId,
  findMacPortListeners,
  readMacUsedMemoryBytes,
};
