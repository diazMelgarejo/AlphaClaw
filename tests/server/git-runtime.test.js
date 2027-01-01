const path = require("path");
const {
  shouldSkipSystemCronInstall,
  resolveGitAskPassPath,
  resolveGitShimPath,
  prependGitShimDirToPath,
  normalizeGitSyncFilePath,
  validateGitSyncFilePath,
  resolveRealGitPath,
  shouldRefreshHourlyGitSyncScript,
} = require("../../lib/cli/git-runtime");

const joinPathList = (...entries) => entries.join(path.delimiter);

describe("cli/git runtime helpers", () => {
  it("honors the system cron install opt-out flag", () => {
    expect(
      shouldSkipSystemCronInstall({
        env: { ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "true" },
      }),
    ).toBe(true);
    expect(
      shouldSkipSystemCronInstall({
        env: { ALPHACLAW_SKIP_SYSTEM_CRON_INSTALL: "0" },
      }),
    ).toBe(false);
  });

  it("resolves git helper paths from runtime environment", () => {
    // No shared-tmp default anymore (H14): without an explicit override the
    // resolver yields "" and boot uses writeGitAskpassScript()'s private
    // mkdtemp dir instead of a predictable /tmp name.
    expect(
      resolveGitAskPassPath({
        env: { TMPDIR: "/runtime/tmp" },
      }),
    ).toBe("");
    expect(resolveGitAskPassPath({ env: {} })).toBe("");
    expect(
      resolveGitAskPassPath({
        env: { ALPHACLAW_GIT_ASKPASS_PATH: "/state/git-askpass" },
      }),
    ).toBe("/state/git-askpass");
    expect(
      resolveGitShimPath({
        env: { ALPHACLAW_GIT_SHIM_PATH: "/state/bin/git" },
      }),
    ).toBe("/state/bin/git");
    expect(resolveGitShimPath({ env: {} })).toBe(path.join("/usr/local/bin", "git"));
  });

  it("prepends custom git shim directories to PATH", () => {
    expect(
      prependGitShimDirToPath({
        env: {
          ALPHACLAW_GIT_SHIM_PATH: "/state/bin/git",
          PATH: joinPathList("/usr/bin", "/bin"),
        },
        shimPath: "/state/bin/git",
      }),
    ).toBe(joinPathList("/state/bin", "/usr/bin", "/bin"));

    expect(
      prependGitShimDirToPath({
        env: {
          ALPHACLAW_GIT_SHIM_PATH: "/state/bin/git",
          PATH: joinPathList("/state/bin", "/usr/bin", "/bin"),
        },
        shimPath: "/state/bin/git",
      }),
    ).toBe(joinPathList("/state/bin", "/usr/bin", "/bin"));

    expect(
      prependGitShimDirToPath({
        env: {
          ALPHACLAW_GIT_SHIM_PATH: "/state/bin/git",
          PATH: joinPathList("/usr/bin", "/state/bin", "/bin"),
        },
        shimPath: "/state/bin/git",
      }),
    ).toBe(joinPathList("/state/bin", "/usr/bin", "/bin"));

    expect(
      prependGitShimDirToPath({
        env: {
          PATH: joinPathList("/usr/bin", "/bin"),
        },
        shimPath: "/usr/local/bin/git",
      }),
    ).toBe(joinPathList("/usr/bin", "/bin"));
  });

  it("resolves a real git path while skipping the installed shim", () => {
    const resolvedPath = resolveRealGitPath({
      shimPath: "/usr/local/bin/git",
      execSyncImpl: () => ["/usr/local/bin/git", "/bin/git"].join("\n"),
      fsModule: {
        constants: { X_OK: 1 },
        accessSync(targetPath) {
          if (targetPath !== path.resolve("/bin/git")) {
            throw new Error("not executable");
          }
        },
      },
    });

    expect(resolvedPath).toBe(path.resolve("/bin/git"));
  });

  it.each([
    ["linux", "which -a git", "/opt/git/bin/git\n"],
    ["darwin", "which -a git", "/opt/git/bin/git\n"],
    ["win32", "where git", "/opt/git/bin/git\r\n"],
  ])("asks %s for git with a command it has", (platform, command, output) => {
    const execSyncImpl = vi.fn(() => output);
    const found = path.resolve("/opt/git/bin/git");
    const fsModule = {
      constants: { X_OK: 1 },
      accessSync: (target) => {
        if (target !== found) throw new Error("not executable");
      },
    };
    expect(resolveRealGitPath({ execSyncImpl, fsModule, platform })).toBe(found);
    expect(execSyncImpl.mock.calls[0][0]).toBe(command);
  });

  it("prefers the explicit hinted path when it is executable", () => {
    const resolvedPath = resolveRealGitPath({
      shimPath: "/usr/local/bin/git",
      hintedPath: "/custom/git",
      execSyncImpl: () => "",
      fsModule: {
        constants: { X_OK: 1 },
        accessSync(targetPath) {
          if (targetPath !== path.resolve("/custom/git")) {
            throw new Error("not executable");
          }
        },
      },
    });

    expect(resolvedPath).toBe(path.resolve("/custom/git"));
  });

  it("normalizes git sync file paths", () => {
    expect(normalizeGitSyncFilePath("")).toBe("");
    expect(normalizeGitSyncFilePath("   ")).toBe("");
    expect(normalizeGitSyncFilePath(" ./workspace\\notes.md ")).toBe(
      "workspace/notes.md",
    );
    expect(normalizeGitSyncFilePath(".//nested/file.txt")).toBe(
      "nested/file.txt",
    );
  });

  it("validates git sync file paths stay within the workspace", () => {
    expect(validateGitSyncFilePath("")).toEqual({ ok: true });
    expect(validateGitSyncFilePath("notes/todo.md")).toEqual({ ok: true });
    expect(validateGitSyncFilePath("/etc/passwd")).toEqual({
      ok: false,
      // Root-agnostic wording (#121): /data only exists on Docker installs.
      error: "[alphaclaw] --file must stay within the managed .openclaw directory",
    });
    expect(validateGitSyncFilePath("../escape.md").ok).toBe(false);
    expect(validateGitSyncFilePath("a/../../b.md").ok).toBe(false);
  });

  it("returns an empty string when no git candidates are executable", () => {
    const resolvedPath = resolveRealGitPath({
      shimPath: "/usr/local/bin/git",
      execSyncImpl: () => {
        throw new Error("which failed");
      },
      fsModule: {
        constants: { X_OK: 1 },
        accessSync: () => {
          throw new Error("not executable");
        },
      },
    });

    expect(resolvedPath).toBe("");
  });

  it("refreshes the managed hourly sync script when it changes or is missing", () => {
    expect(
      shouldRefreshHourlyGitSyncScript({
        packagedSyncScript: "echo managed script\n",
        installedSyncScript: "",
      }),
    ).toBe(true);

    expect(
      shouldRefreshHourlyGitSyncScript({
        packagedSyncScript: "echo managed script v2\n",
        installedSyncScript: "echo managed script v1\n",
      }),
    ).toBe(true);

    expect(
      shouldRefreshHourlyGitSyncScript({
        packagedSyncScript: "echo managed script\n",
        installedSyncScript: "echo managed script\n",
      }),
    ).toBe(false);
  });
});
