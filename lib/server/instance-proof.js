/**
 * Lets a local client check which AlphaClaw install it is talking to.
 *
 * Port, path and version do not identify an install: two of them can share a version, and even a
 * port, on different loopback addresses. So each start writes a new random key to a private file
 * in the data folder. A client that can read this file sends a random nonce, and the server signs
 * it with the key, together with the address and port that the request arrived on. Those stop
 * another program from passing the question on to the real server.
 *
 * It does not protect from a program that runs as the same user: that can read the key and .env.
 */
const crypto = require("crypto");
const http = require("http");
const path = require("path");
const { version: kVersion } = require("../../package.json");

const kInstanceFile = "alphaclaw-instance.json";
const kProofPath = "/instance-proof";
const kProofContext = "alphaclaw-instance-v1";
const kNoncePattern = /^[0-9a-f]{64}$/;
const kKeyPattern = kNoncePattern;
const kAppDir = path.resolve(__dirname, "..", "..");

/** An IPv4 client of a dual-stack server shows up as ::ffff:a.b.c.d. */
const plainAddress = (address) => String(address || "").replace(/^::ffff:/i, "");

const signProof = ({ key, nonce, address, port }) =>
  crypto
    .createHmac("sha256", Buffer.from(key, "hex"))
    .update(JSON.stringify([kProofContext, nonce, plainAddress(address), port]))
    .digest("hex");

const isProof = (proof, expected) =>
  kKeyPattern.test(String(proof)) &&
  crypto.timingSafeEqual(Buffer.from(proof, "hex"), Buffer.from(expected, "hex"));

/** Ask the server on `address`:`port` to prove that it holds `key`. Never rejects. */
const checkProof = ({ key, address, port, timeoutMs = 1500 }) =>
  new Promise((resolve) => {
    const nonce = crypto.randomBytes(32).toString("hex");
    const req = http.get(
      {
        host: address,
        port,
        path: `${kProofPath}?nonce=${nonce}`,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        const { remoteAddress, remotePort } = res.socket;
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
          if (text.length > 1024) req.destroy();
        });
        res.on("error", () => resolve(false));
        res.on("close", () => resolve(false));
        res.on("end", () => {
          let proof;
          try {
            proof = JSON.parse(text).proof;
          } catch {
            /* not AlphaClaw */
          }
          resolve(
            isProof(proof, signProof({ key, nonce, address: remoteAddress, port: remotePort })),
          );
        });
      },
    );
    req.on("error", () => resolve(false));
    // A damaged record can hold a port that http refuses at once.
  }).catch(() => false);

const createInstanceProof = ({ fs, rootDir }) => {
  const key = crypto.randomBytes(32).toString("hex");
  const file = path.join(rootDir, kInstanceFile);

  /** The route is public, as /health is: the client has no session yet. It only returns a signature. */
  const registerRoute = (app) => {
    app.get(kProofPath, (req, res) => {
      const { nonce } = req.query;
      if (typeof nonce !== "string" || !kNoncePattern.test(nonce)) {
        return res.status(400).json({ error: "nonce must be 64 lowercase hex characters" });
      }
      const { localAddress, localPort } = req.socket;
      res.set("Cache-Control", "no-store");
      return res.json({ proof: signProof({ key, nonce, address: localAddress, port: localPort }) });
    });
  };

  /** Write the key and where this server listens. Call it once the server is listening. */
  const publish = ({ address, port }) => {
    // A server on all addresses is reached through loopback.
    const reachable = { "0.0.0.0": "127.0.0.1", "::": "::1" }[address] || address;
    const record = {
      key,
      pid: process.pid,
      address: reachable,
      port,
      version: kVersion,
      appDir: kAppDir,
    };
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.rmSync(temporary, { force: true });
      fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "wx" });
      fs.renameSync(temporary, file);
    } catch (err) {
      fs.rmSync(temporary, { force: true });
      console.error(`[alphaclaw] Could not write ${kInstanceFile}: ${err.message}`);
    }
  };

  const readRecord = () => {
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      return kKeyPattern.test(record.key) ? record : null;
    } catch {
      return null;
    }
  };

  /**
   * The other live server on this data folder, or null. An update starts the new process just
   * before the old one exits, so a server that still answers gets a moment to stop.
   *
   * It cannot see a server in another container that shares the folder.
   */
  const findOtherServer = async ({ patienceMs = 5000, intervalMs = 250 } = {}) => {
    const deadline = Date.now() + patienceMs;
    for (;;) {
      const record = readRecord();
      if (!record || !(await checkProof(record))) return null;
      if (Date.now() >= deadline) return { pid: record.pid, port: record.port };
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };

  /**
   * Publish this server, unless another one has the data folder: then return that one. Of two that
   * start at the same moment, the last to write keeps the folder and the other sees it here.
   */
  const claim = async (listening, { settleMs = 500 } = {}) => {
    const other = await findOtherServer({ patienceMs: 0 });
    if (other) return other;
    publish(listening);
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const record = readRecord();
    return record && record.key !== key ? findOtherServer({ patienceMs: 0 }) : null;
  };

  return { registerRoute, publish, findOtherServer, claim };
};

module.exports = { createInstanceProof, checkProof, kInstanceFile, kProofPath };
