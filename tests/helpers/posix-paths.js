// Fake file systems in these tests are keyed by "/" paths. On Windows the code
// under test builds "\" paths with the same meaning, so convert them before the
// fakes see them. On macOS and Linux both helpers change nothing.
const kIsWindows = process.platform === "win32";

const toPosixPath = (value) =>
  kIsWindows && typeof value === "string" ? value.replaceAll("\\", "/") : value;

const kSecondPathArgMethods = new Set(["copyFileSync", "cpSync", "renameSync"]);

// Looks methods up on every call, so a test can still replace or inspect the
// original mocks after wrapping them.
const posixFs = (fsLike) => {
  if (!kIsWindows || !fsLike) return fsLike;
  return new Proxy(fsLike, {
    get: (target, name) => {
      const member = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (first, second, ...rest) =>
        target[name](
          toPosixPath(first),
          kSecondPathArgMethods.has(name) ? toPosixPath(second) : second,
          ...rest,
        );
    },
  });
};

module.exports = { posixFs, toPosixPath };
