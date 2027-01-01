const { classifyAnchor, classifyKeyRead } = require("../../lib/plugin/relay-guard/confirm");

// macOS has no /proc: BSD ps is how one process reads another's environment
// (`ps -E`, or the dashless `ps e` forms). BSD sed needs `-i ''`.
const kRoot = "/srv/fixture-root";
const keyRead = (command, platform, toolName = "exec") =>
  classifyKeyRead({
    toolName,
    params: toolName === "exec" ? { command } : { action: "write", sessionId: "s1", data: command + "\n" },
    rootDir: kRoot,
    platform,
  });

describe("relay guard on macOS", () => {
  it("refuses a ps that prints process environments", () => {
    for (const command of [
      "ps e",
      "ps eww",
      "ps auxe",
      "ps auxeww",
      "ps -E",
      "ps -Eww -p 1",
      "ps -axEww -o pid=,command=",
      "ps -p 1 -E",
      "/bin/ps eww 1",
      "sudo ps -E",
      "env LC_ALL=C ps eww",
      "bash -c 'ps eww'",
      "true && ps e | grep TOKEN",
      "echo $(ps -E)",
    ]) {
      for (const toolName of ["exec", "process"]) {
        expect(keyRead(command, "darwin", toolName), toolName + ": " + command).toMatchObject({ environ: true, ps: true });
      }
    }
  });

  it("lets through a ps that prints no environment, and text that only mentions one", () => {
    for (const command of [
      "ps",
      "ps aux",
      "ps -ef",
      "ps -e",
      "ps -axo pid=,ppid=,command=",
      "ps -o etime= -p 1",
      "ps -U everyone",
      "ps aux | grep -E node",
      "grep -e ps notes.txt",
      "echo 'ps eww' >> memory/notes.md",
      "lsof -i",
    ]) {
      expect(keyRead(command, "darwin"), command).toBeNull();
    }
  });

  it("leaves the Linux verdict on ps as it was", () => {
    expect(keyRead("ps eww", "linux")).toBeNull();
    expect(keyRead("ps -E", "linux")).toBeNull();
  });

  it("stays linear on a long run of delimiters", () => {
    const started = Date.now();
    keyRead("{a,b}".repeat(20000) + " ps aux", "darwin");
    // gstack-timing-ok: 100 KB; a quadratic scan takes many seconds
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("refuses an in-place sed of openclaw.json in the GNU and the BSD spelling", () => {
    for (const command of ["sed -i s/relay-guard/x/ openclaw.json", "sed -i '' s/relay-guard/x/ openclaw.json", "sed -i '' -e s/relay-guard/x/ openclaw.json", "sed -i '' s/allow/x/ openclaw.{json,}"]) {
      expect(classifyAnchor({ toolName: "exec", params: { command }, rootDir: kRoot }), command).not.toBeNull();
    }
  });
});
