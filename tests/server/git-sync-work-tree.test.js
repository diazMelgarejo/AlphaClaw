const path = require("path");

const { findBorrowedGitDirOwner } = require("../../lib/cli/git-sync");

// Which folder is the work tree when .openclaw/.git borrows the .git of a
// folder above. Both path flavors run on every system, so Linux CI also covers
// the Windows case, where a wrong answer once committed the deletion of every
// file above .openclaw.
const noLinks = { realpathSync: (target) => target };

describe("git-sync: owner of a borrowed git directory", () => {
  const owner = (pathModule, gitDir, shownTopLevel, fsModule = noLinks) =>
    findBorrowedGitDirOwner({ gitDir, shownTopLevel, fsModule, pathModule });

  it("finds it on Linux and macOS", () => {
    expect(owner(path.posix, "/srv/outer/.git", "/srv/outer/.openclaw")).toBe("/srv/outer");
  });

  it("finds it on Windows, where git prints forward slashes", () => {
    expect(owner(path.win32, "C:\\srv\\outer\\.git", "C:/srv/outer/.openclaw")).toBe("C:\\srv\\outer");
    expect(owner(path.win32, "C:/srv/outer/.git", "C:/srv/outer/.openclaw")).toBe("C:\\srv\\outer");
  });

  it("finds it on Windows when the drive letter differs in case", () => {
    expect(owner(path.win32, "c:\\srv\\outer\\.git", "C:/srv/outer/.openclaw")).toBe("c:\\srv\\outer");
  });

  it("compares real paths, so a link or a short name does not hide it", () => {
    const real = { "C:/RUN~1/outer/.openclaw": "C:\\Runner\\outer\\.openclaw", "C:\\RUN~1\\outer\\.openclaw\\.git": "C:\\Runner\\outer\\.git" };
    const fsModule = { realpathSync: (target) => real[target] };
    expect(owner(path.win32, "C:\\RUN~1\\outer\\.openclaw\\.git", "C:/RUN~1/outer/.openclaw", fsModule)).toBe("C:\\Runner\\outer");
  });

  it("uses the paths as given when they cannot be read", () => {
    const fsModule = { realpathSync: () => { throw new Error("ENOENT"); } };
    expect(owner(path.posix, "/srv/outer/.git", "/srv/outer/.openclaw", fsModule)).toBe("/srv/outer");
  });

  it.each([
    ["the repository's own git directory", path.posix, "/srv/.openclaw/.git", "/srv/.openclaw"],
    ["the same on Windows", path.win32, "C:\\srv\\.openclaw\\.git", "C:/srv/.openclaw"],
    ["a folder beside it with the same start of its name", path.posix, "/srv/outer/.git", "/srv/outer-two"],
    ["another drive", path.win32, "C:\\srv\\.git", "D:/srv/.openclaw"],
    ["a git directory with another name", path.posix, "/srv/outer/repo.git", "/srv/outer/repo.git/x"],
  ])("returns null for %s", (_name, pathModule, gitDir, top) => {
    expect(owner(pathModule, gitDir, top)).toBeNull();
  });
});
