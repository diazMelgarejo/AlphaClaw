const fs = require("fs");

// Operator hooks run with a fixed system PATH, and on a Mac node usually lives
// outside it (/opt/homebrew/bin, nvm): `#!/usr/bin/env node` would exit 127.
// Run such a hook with AlphaClaw's own node instead. PATH stays as it is:
// those folders are writable by the user the agent runs as.
const kEnvNodeShebang = /^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*\r?\n/;

const hookCommandOf = ({ fd, execPath, platform, nodePath = process.execPath }) => {
  if (platform === "darwin") {
    try {
      const head = Buffer.alloc(64);
      // Position 0, read from the inspected fd: the file's offset is not moved.
      const length = fs.readSync(fd, head, 0, head.length, 0);
      if (kEnvNodeShebang.test(head.toString("utf8", 0, length))) {
        return { file: nodePath, args: [execPath] };
      }
    } catch {}
  }
  return { file: execPath, args: [] };
};

module.exports = { hookCommandOf };
