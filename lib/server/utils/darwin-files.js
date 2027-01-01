// What macOS offers where Linux has /proc: who holds which file open (lsof),
// when a process started and what it runs (ps), and an open() that refuses a
// symlink anywhere in the path.
//
// lsof without root lists only this account's processes. A caller may treat a
// file as free only when it is this account's own; anything else is unknown.
// A failed, timed out, oversized or implausible reading is null ("unknown"),
// never an empty list.
const fs = require("fs");
const path = require("path");
const childProcess = require("child_process");

const kLsofPath = "/usr/sbin/lsof";
const kPsPath = "/bin/ps";
const kTimeoutMs = 10_000;
const kMaxBuffer = 32 * 1024 * 1024;
const kMaxTreeEntries = 200_000;
// <sys/fcntl.h> O_NOFOLLOW_ANY (macOS 11+; Node does not name it): the open
// fails if any component of the path is a symlink. The kernel rejects it
// together with O_NOFOLLOW.
const kNoFollowAny = 0x20000000;
// +L adds the link count, so a deleted file is known; -F ...0 ends every field
// with NUL and every record set with a newline.
const kLsofArgs = ["-n", "-P", "-w", "+L", "-F", "pcftDsikn0"];

const execOptions = () => ({
  encoding: "utf8",
  timeout: kTimeoutMs,
  maxBuffer: kMaxBuffer,
  killSignal: "SIGKILL",
  // UTC and C so lstart parses the same in every process. lsof gets a UTF-8
  // character type so it does not escape non-ASCII names.
  env: { LANG: "C", LC_ALL: "", LC_CTYPE: "UTF-8", LC_TIME: "C", LC_MESSAGES: "C", TZ: "UTC" },
  stdio: ["ignore", "pipe", "ignore"],
});

const runSync = (file, args) => childProcess.execFileSync(file, args, execOptions());
const runAsync = (file, args) =>
  new Promise((resolve, reject) => {
    childProcess.execFile(file, args, execOptions(), (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });

const inodeKey = (dev, ino) => `${dev ?? "*"}:${ino}`;

// [{ pid, command, fd, type, dev, ino, links, size, path }], or null when the
// output does not even list this process.
const parseLsof = (text, selfPid = process.pid) => {
  const records = [];
  let current = null;
  let sawSelf = false;
  for (const line of String(text).split("\n")) {
    const fields = {};
    for (const field of line.split("\0")) {
      if (field) fields[field[0]] = field.slice(1);
    }
    if (fields.p !== undefined) {
      current = { pid: Number(fields.p), command: fields.c ?? null };
      if (current.pid === selfPid) sawSelf = true;
      continue;
    }
    if (fields.f === undefined || !current) continue;
    const number = (value) => (value === undefined ? null : Number(value));
    records.push({
      ...current,
      fd: fields.f,
      type: fields.t ?? null,
      dev: number(fields.D),
      ino: number(fields.i),
      links: number(fields.k),
      size: number(fields.s),
      path: fields.n ?? "",
    });
  }
  return sawSelf ? records : null;
};

const readOpenRecordsSync = ({ run = runSync, selfPid } = {}) => {
  try {
    return parseLsof(run(kLsofPath, kLsofArgs), selfPid);
  } catch {
    return null;
  }
};

const readOpenRecords = async ({ run = runAsync, selfPid } = {}) => {
  try {
    return parseLsof(await run(kLsofPath, kLsofArgs), selfPid);
  } catch {
    return null;
  }
};

const heldInodes = (records) =>
  new Set(records.filter((record) => record.ino !== null).map((record) => inodeKey(record.dev, record.ino)));

// Whether any file or folder at or under target is one of the held inodes,
// whatever name lsof printed for it (case, a hard link, an escaped byte).
// Never follows a symlink. Anything that cannot be checked counts as held.
const holdsInode = (target, inodes, fsModule = fs) => {
  const stack = [target];
  let seen = 0;
  while (stack.length) {
    const current = stack.pop();
    seen += 1;
    if (seen > kMaxTreeEntries) return true;
    try {
      const stat = fsModule.lstatSync(current);
      if (inodes.has(inodeKey(stat.dev, stat.ino)) || inodes.has(inodeKey(null, stat.ino))) return true;
      if (stat.isDirectory()) {
        for (const name of fsModule.readdirSync(current)) stack.push(path.join(current, name));
      }
    } catch (error) {
      if (error?.code !== "ENOENT") return true;
    }
  }
  return false;
};

// { state, startSeconds } of a live process, or null (gone or unknown).
const readProcessStart = (pid, { run = runSync } = {}) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    const match = /^\s*(\S+)\s+(\S.*?)\s*$/m.exec(run(kPsPath, ["-o", "stat=,lstart=", "-p", String(pid)]));
    if (!match) return null;
    const startMs = Date.parse(`${match[2]} UTC`);
    return Number.isFinite(startMs) ? { state: match[1][0], startSeconds: startMs / 1000 } : null;
  } catch {
    return null;
  }
};

const psCommandArgs = (pids) => ["-o", "pid=,command=", "-p", pids.join(",")];

const parsePsCommands = (text) => {
  const commands = new Map();
  for (const line of String(text).split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match) commands.set(Number(match[1]), match[2]);
  }
  return commands;
};

module.exports = {
  kLsofPath,
  kPsPath,
  kNoFollowAny,
  runSync,
  runAsync,
  parseLsof,
  readOpenRecords,
  readOpenRecordsSync,
  heldInodes,
  holdsInode,
  readProcessStart,
  psCommandArgs,
  parsePsCommands,
};
