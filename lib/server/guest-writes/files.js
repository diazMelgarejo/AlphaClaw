const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { GuestWriteError } = require("./constants");
const { kNoFollowAny } = require("../utils/darwin-files");

// Picking up a member's file from their own scratch folder
// (<scratchRoot>/<member_slug>/tmp). The member owns that folder and can
// swap anything inside it at any moment, so nothing is trusted from a path
// check alone: the file is opened once with O_NOFOLLOW | O_NONBLOCK (a
// symlink fails, a FIFO never blocks), and every later check is on that
// open descriptor. It must be a regular file owned by the claim's uid with
// one link, the same inode the lstat saw, within the size cap, and the
// kernel's own path for the descriptor (/proc/self/fd) must lie inside the
// member's scratch folder, which rules out a swapped parent directory.
//
// macOS has no /proc/self/fd and Node no F_GETPATH. There the open itself
// refuses a symlink in any part of the path (O_NOFOLLOW_ANY), below the
// resolved scratch folder, and every part from that folder down must be the
// same real folder or file before and after the open. Only the descriptor is
// read. A folder renamed into scratch is inside scratch, as on Linux.
const refuse = (detail) => new GuestWriteError("guest_file_refused", detail);

const resolveScratchDir = ({ scratchRoot, memberSlug }) => path.join(scratchRoot, memberSlug, "tmp");

const readFdFully = (fd, size, fsModule) => {
  const buffer = Buffer.alloc(size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const read = fsModule.readSync(fd, buffer, offset, buffer.length - offset, offset);
    if (read === 0) break;
    offset += read;
  }
  return { buffer: buffer.subarray(0, offset), grew: offset > size };
};

// [dev:ino] of every part of rel below root, root included, or null when a
// part is missing or is not a plain folder (the last one: a plain file).
const identifyParts = (root, rel, fsModule) => {
  const parts = rel.split(path.sep);
  const found = [];
  let current = root;
  try {
    for (let index = 0; index <= parts.length; index += 1) {
      if (index > 0) current = path.join(current, parts[index - 1]);
      const stat = fsModule.lstatSync(current);
      if (index === parts.length ? !stat.isFile() : !stat.isDirectory()) return null;
      found.push(`${stat.dev}:${stat.ino}`);
    }
  } catch {
    return null;
  }
  return found.join(" ");
};

const pickupScratchFile = ({ filePath, scratchRoot, memberSlug, memberUid, maxBytes, fsModule = fs, procFdDir = "/proc/self/fd", platform = process.platform }) => {
  if (!scratchRoot) throw refuse("no_scratch_root");
  if (typeof filePath !== "string" || !path.isAbsolute(filePath) || filePath.includes("\u0000")) throw refuse("not_absolute");
  if (path.normalize(filePath) !== filePath || filePath.split("/").includes("..")) throw refuse("traversal");
  const scratchDir = resolveScratchDir({ scratchRoot, memberSlug });
  if (!filePath.startsWith(scratchDir + "/")) throw refuse("outside_scratch");
  let realScratch;
  try {
    realScratch = fsModule.realpathSync(scratchDir);
  } catch {
    throw refuse("no_scratch_dir");
  }
  let before;
  try {
    before = fsModule.lstatSync(filePath);
  } catch {
    throw refuse("missing");
  }
  if (!before.isFile()) throw refuse("not_regular");
  const isDarwin = platform === "darwin";
  const rel = path.relative(scratchDir, filePath);
  const realPath = path.join(realScratch, rel);
  const identity = isDarwin ? identifyParts(realScratch, rel, fsModule) : null;
  if (isDarwin && !identity) throw refuse("swapped");
  let fd;
  try {
    // The kernel rejects O_NOFOLLOW_ANY together with O_NOFOLLOW.
    const noFollow = isDarwin ? kNoFollowAny : fs.constants.O_NOFOLLOW;
    fd = fsModule.openSync(isDarwin ? realPath : filePath, fs.constants.O_RDONLY | noFollow | fs.constants.O_NONBLOCK);
  } catch {
    throw refuse("open_failed");
  }
  try {
    const stat = fsModule.fstatSync(fd);
    if (!stat.isFile()) throw refuse("not_regular");
    if (stat.uid !== memberUid) throw refuse("wrong_owner");
    if (stat.nlink !== 1) throw refuse("hardlink");
    if (stat.ino !== before.ino || stat.dev !== before.dev) throw refuse("swapped");
    if (stat.size > maxBytes) throw refuse("oversize");
    if (isDarwin) {
      const after = identifyParts(realScratch, rel, fsModule);
      if (after !== identity || !after.endsWith(` ${stat.dev}:${stat.ino}`)) throw refuse("swapped");
    } else {
      let real;
      try {
        real = fsModule.readlinkSync(path.join(procFdDir, String(fd)));
      } catch {
        throw refuse("no_fd_path");
      }
      if (!real.startsWith(realScratch + "/")) throw refuse("outside_scratch");
    }
    const { buffer, grew } = readFdFully(fd, stat.size, fsModule);
    if (grew || buffer.length > maxBytes) throw refuse("oversize");
    return {
      buffer,
      name: path.basename(filePath),
      size: buffer.length,
      sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
    };
  } finally {
    try {
      fsModule.closeSync(fd);
    } catch {}
  }
};

// The kept copy: <filesDir>/<group_slug>/<member_slug>/<save id>-<safe name>,
// root, directories 0700, the file 0600 and never executable. The save id
// (the first 16 hex of the save's idempotency key) makes the copy the one
// save's own, so removing one save's file never removes another's. Returns
// the path relative to filesDir.
const storeGuestFile = ({ filesDir, groupSlug, memberSlug, saveId, picked, fsModule = fs }) => {
  const safeName = picked.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";
  if (!/^[0-9a-f]{16}$/.test(String(saveId))) throw new GuestWriteError("guest_save_failed", "bad_save_id");
  const rel = path.join(groupSlug, memberSlug, saveId + "-" + safeName);
  const target = path.join(filesDir, rel);
  fsModule.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = target + ".tmp-" + crypto.randomBytes(6).toString("hex");
  fsModule.writeFileSync(temp, picked.buffer, { mode: 0o600, flag: "wx" });
  fsModule.renameSync(temp, target);
  return rel;
};

const removeGuestFile = ({ filesDir, rel, fsModule = fs }) => {
  const target = path.join(filesDir, rel);
  if (!target.startsWith(filesDir + path.sep)) return false;
  try {
    fsModule.unlinkSync(target);
    return true;
  } catch (error) {
    return error?.code === "ENOENT";
  }
};

module.exports = { pickupScratchFile, storeGuestFile, removeGuestFile, resolveScratchDir };
