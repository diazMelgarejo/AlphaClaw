const {
  createWatchdogTerminalService,
} = require("../../lib/server/watchdog-terminal");

// Spawns the real shell behind the real `script` wrapper: a mocked spawn
// cannot show whether this platform's `script` accepts Node's stdio.
const describePosix = process.platform === "win32" ? describe.skip : describe;

const waitFor = async (predicate, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
};

describePosix("server/watchdog-terminal (real process)", () => {
  let service;
  let sessionId;
  const read = () => service.readOutput({ sessionId });

  beforeEach(() => {
    service = createWatchdogTerminalService({
      shell: "/bin/sh",
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    sessionId = service.createOrReuseSession().id;
  });

  afterEach(() => {
    service.disposeSession();
  });

  it("runs typed input on a terminal", async () => {
    service.writeInput({
      sessionId,
      input: "test -t 0 && echo tty-$((6*7))\n",
    });

    await waitFor(() => read().output.includes("tty-42") || read().ended);

    expect(read().output).toContain("tty-42");
    expect(read().ended).toBe(false);
  });

  it("reports the session as ended when the shell exits", async () => {
    service.writeInput({ sessionId, input: "echo ready-$((1+1))\n" });
    expect(await waitFor(() => read().output.includes("ready-2"))).toBe(true);

    service.writeInput({ sessionId, input: "exit\n" });

    expect(await waitFor(() => read().ended)).toBe(true);
  });
});
