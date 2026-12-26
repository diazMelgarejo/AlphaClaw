const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const {
  createInstanceProof,
  checkProof,
  kInstanceFile,
  kProofPath,
} = require("../../lib/server/instance-proof");
const { startServerLifecycle } = require("../../lib/server/init/server-lifecycle");

const kLoopback = "127.0.0.1";

describe("server/instance-proof", () => {
  let dir;
  let closers;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "alphaclaw-proof-"));
    closers = [];
  });

  afterEach(async () => {
    await Promise.all(closers.map((close) => close()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const listen = async (handler, host = kLoopback) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, host, resolve));
    const close = () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    closers.push(close);
    return { ...server.address(), server, close };
  };

  const startInstall = async (name = "data", host = kLoopback) => {
    const rootDir = path.join(dir, name);
    fs.mkdirSync(rootDir, { recursive: true });
    const proof = createInstanceProof({ fs, rootDir });
    const app = express();
    proof.registerRoute(app);
    const listener = await listen(app, host);
    proof.publish(listener.server.address());
    const file = path.join(rootDir, kInstanceFile);
    return { ...listener, proof, file, record: JSON.parse(fs.readFileSync(file, "utf8")) };
  };

  const ask = (port, query) => fetch(`http://${kLoopback}:${port}${kProofPath}${query}`);

  it("publishes where it listens and what it runs, and then proves it", async () => {
    const { record, port } = await startInstall();
    expect(record).toEqual({
      key: expect.stringMatching(/^[0-9a-f]{64}$/),
      pid: process.pid,
      address: kLoopback,
      port,
      version: require("../../package.json").version,
      appDir: path.resolve(__dirname, "..", ".."),
    });
    expect(await checkProof(record)).toBe(true);
    expect(fs.readdirSync(path.join(dir, "data"))).toEqual([kInstanceFile]);
  });

  it.skipIf(process.platform === "win32")("keeps the key private", async () => {
    const { file } = await startInstall();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("uses a new key at every start", async () => {
    const first = await startInstall();
    const second = await startInstall();
    expect(second.record.key).not.toBe(first.record.key);
    expect(await checkProof({ ...first.record, port: second.port })).toBe(false);
  });

  it("does not take a second install for the first", async () => {
    const first = await startInstall("first");
    const second = await startInstall("second");
    expect(await checkProof({ ...first.record, port: second.port })).toBe(false);
  });

  it("rejects a program that passes the question on to the real server", async () => {
    const real = await startInstall();
    const relay = await listen((req, res) => {
      http.get({ host: kLoopback, port: real.port, path: req.url }, (answer) => answer.pipe(res));
    });
    expect(await checkProof({ ...real.record, port: relay.port })).toBe(false);
  });

  it("proves itself through a server that listens on all addresses", async () => {
    const { record } = await startInstall("data", "0.0.0.0");
    expect(record.address).toBe(kLoopback);
    expect(await checkProof(record)).toBe(true);
  });

  it.each(["", "?nonce=", "?nonce=abc", `?nonce=${"A".repeat(64)}`, `?nonce[]=${"a".repeat(64)}`])(
    "refuses the nonce in %j",
    async (query) => {
      const { port } = await startInstall();
      const response = await ask(port, query);
      expect(response.status).toBe(400);
      expect(await response.json()).not.toHaveProperty("proof");
    },
  );

  it("never returns the key", async () => {
    const { port, record } = await startInstall();
    const response = await ask(port, `?nonce=${crypto.randomBytes(32).toString("hex")}`);
    const text = await response.text();
    expect(Object.keys(JSON.parse(text))).toEqual(["proof"]);
    expect(text).not.toContain(record.key);
  });

  it.each([
    ["nonsense", (res) => res.end("ok")],
    ["a proof of the wrong length", (res) => res.end('{"proof":"ab"}')],
    ["too much", (res) => res.end("x".repeat(5000))],
    ["nothing", () => {}],
    ["half an answer", (res) => res.write("{", () => res.destroy())],
  ])("treats %s as no proof", async (_name, answer) => {
    const other = await listen((_req, res) => answer(res));
    const record = { key: "a".repeat(64), address: kLoopback, port: other.port, timeoutMs: 300 };
    expect(await checkProof(record)).toBe(false);
  });

  describe("findOtherServer", () => {
    const newcomer = () => createInstanceProof({ fs, rootDir: path.join(dir, "data") });
    const quick = { patienceMs: 100, intervalMs: 20 };

    it("reports a live server on the same data folder", async () => {
      const { port } = await startInstall();
      expect(await newcomer().findOtherServer(quick)).toEqual({ pid: process.pid, port });
    });

    it("waits for a predecessor that is about to exit", async () => {
      const { close } = await startInstall();
      setTimeout(close, 80);
      expect(await newcomer().findOtherServer({ patienceMs: 5000, intervalMs: 20 })).toBeNull();
    });

    it("ignores the record of a server that is gone, even if its port is used again", async () => {
      const { port, close } = await startInstall();
      await close();
      expect(await newcomer().findOtherServer(quick)).toBeNull();
      const other = http.createServer((_req, res) => res.end("other"));
      await new Promise((resolve) => other.listen(port, kLoopback, resolve));
      closers.push(() => new Promise((resolve) => other.close(resolve)));
      expect(await newcomer().findOtherServer(quick)).toBeNull();
    });

    it.each([undefined, "", "not json", "null", '{"key":"short"}', `{"key":"${"a".repeat(64)}","port":99999999}`])(
      "starts when the record is %j",
      async (text) => {
        fs.mkdirSync(path.join(dir, "data"));
        if (text !== undefined) fs.writeFileSync(path.join(dir, "data", kInstanceFile), text);
        expect(await newcomer().findOtherServer(quick)).toBeNull();
      },
    );
  });

  it("leaves the data folder to one of two servers that start at the same moment", async () => {
    const rootDir = path.join(dir, "data");
    fs.mkdirSync(rootDir);
    const claims = await Promise.all(
      [1, 2].map(async () => {
        const proof = createInstanceProof({ fs, rootDir });
        const app = express();
        proof.registerRoute(app);
        const { server, port } = await listen(app);
        return { port, other: await proof.claim(server.address(), { settleMs: 200 }) };
      }),
    );
    const winner = claims.find(({ other }) => other === null);
    const loser = claims.find(({ other }) => other !== null);
    expect(loser.other).toEqual({ pid: process.pid, port: winner.port });
  });

  it("does not claim a data folder that a live server has", async () => {
    const { port, file, record } = await startInstall();
    const late = createInstanceProof({ fs, rootDir: path.join(dir, "data") });
    expect(await late.claim({ address: kLoopback, port: 1 })).toEqual({ pid: process.pid, port });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(record);
  });

  it("starts without a record when the file cannot be written", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const proof = createInstanceProof({ fs, rootDir: path.join(dir, "missing") });
    expect(() => proof.publish({ address: kLoopback, port: 1 })).not.toThrow();
    expect(error).toHaveBeenCalledOnce();
  });

  it("is published once the server listens, and before anything boots", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const order = [];
    const server = { listen: vi.fn() };
    startServerLifecycle({
      server,
      PORT: 3000,
      isOnboarded: () => true,
      runOnboardedBootSequence: () => order.push("boot"),
      onListening: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("published");
      },
    });
    expect(order).toEqual([]);
    await server.listen.mock.calls[0][2]();
    expect(order).toEqual(["published", "boot"]);
  });
});
