// Fake file systems in these tests are keyed by "/" paths. On Windows the code
// under test builds "\" paths with the same meaning, so convert them before the
// fakes see them. On macOS and Linux both helpers change nothing.
const kIsWindows = process.platform === "win32";

const toPosixPath = (value) =>
  kIsWindows && typeof value === "string" ? value.replaceAll("\\", "/") : value;

// For trees that exist only in a fake: path.resolve("/data") is "D:\\data" on
// Windows, so drop the drive letter too. Never use this for a real folder.
const toFakePath = (value) => {
  const posix = toPosixPath(value);
  return kIsWindows && typeof posix === "string" ? posix.replace(/^[A-Za-z]:(?=\/)/, "") : posix;
};

const kSecondPathArgMethods = new Set(["copyFileSync", "cpSync", "renameSync"]);

// Looks methods up on every call, so a test can still replace or inspect the
// original mocks after wrapping them.
// stripDrive: for a fake whose whole tree is made up (see toFakePath).
const posixFs = (fsLike, { stripDrive = false } = {}) => {
  if (!kIsWindows || !fsLike) return fsLike;
  const convert = stripDrive ? toFakePath : toPosixPath;
  return new Proxy(fsLike, {
    get: (target, name) => {
      const member = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (first, second, ...rest) =>
        target[name](
          convert(first),
          kSecondPathArgMethods.has(name) ? convert(second) : second,
          ...rest,
        );
    },
  });
};

module.exports = { posixFs, toFakePath, toPosixPath };
