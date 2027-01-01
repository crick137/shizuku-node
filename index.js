"use strict";
// Minimal VLESS (WebSocket + XHTTP) node for HTTP-edge PaaS.
// Engine: official Xray-core release from github.com/XTLS/Xray-core.
// Credentials come from env: UUID, WS_PATH, XHTTP_PATH. PORT from platform.
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");
const { spawn } = require("child_process");

const PORT = parseInt(process.env.PORT || "8080", 10);
const WS_PORT = 5002;
const XHTTP_PORT = 5001;
const UUID = process.env.UUID || crypto.randomUUID();
const WS_PATH = process.env.WS_PATH || "/ws-" + crypto.randomBytes(4).toString("hex");
const XHTTP_PATH = process.env.XHTTP_PATH || "/xh-" + crypto.randomBytes(4).toString("hex");
const ROOT = require("os").tmpdir();
const XRAY = path.join(ROOT, "xray");

function download(url, dest, redirects = 0) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 5) {
        res.resume();
        return resolve(download(res.headers.location, dest, redirects + 1));
      }
      if (res.statusCode !== 200) return reject(new Error("download HTTP " + res.statusCode));
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on("finish", () => out.close(resolve));
      out.on("error", reject);
    }).on("error", reject);
  });
}

// Extract one file from a zip using only zlib (stored or deflate entries).
function unzipOne(zipPath, entryName, destPath) {
  const buf = fs.readFileSync(zipPath);
  // Find End Of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 66000; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: EOCD not found");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("zip: bad central dir");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    if (name === entryName) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);
      const data = method === 0 ? comp : zlib.inflateRawSync(comp);
      fs.writeFileSync(destPath, data);
      fs.chmodSync(destPath, 0o755);
      return;
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error("zip: entry not found " + entryName);
}

async function ensureXray() {
  if (fs.existsSync(XRAY)) return;
  const zip = path.join(ROOT, "xray.zip");
  const arch = process.arch === "arm64" ? "arm64-v8a" : "64";
  await download(
    `https://github.com/XTLS/Xray-core/releases/latest/download/Xray-linux-${arch}.zip`,
    zip
  );
  unzipOne(zip, "xray", XRAY);
  fs.unlinkSync(zip);
}

function xrayConfig() {
  return {
    log: { loglevel: "warning" },
    inbounds: [
      {
        listen: "127.0.0.1", port: WS_PORT, protocol: "vless",
        settings: { clients: [{ id: UUID }], decryption: "none" },
        streamSettings: { network: "ws", security: "none", wsSettings: { path: WS_PATH } },
        sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true },
      },
      {
        listen: "127.0.0.1", port: XHTTP_PORT, protocol: "vless",
        settings: { clients: [{ id: UUID }], decryption: "none" },
        streamSettings: { network: "xhttp", security: "none", xhttpSettings: { path: XHTTP_PATH, mode: "auto" } },
        sniffing: { enabled: true, destOverride: ["http", "tls", "quic"], routeOnly: true },
      },
    ],
    outbounds: [{ protocol: "freedom", tag: "direct" }],
  };
}

async function main() {
  await ensureXray();
  const cfgPath = path.join(ROOT, "config.json");
  fs.writeFileSync(cfgPath, JSON.stringify(xrayConfig()));
  const child = spawn(XRAY, ["run", "-config", cfgPath], { stdio: "inherit" });
  child.on("exit", (code) => { console.error("xray exited", code); process.exit(code || 1); });

  const server = http.createServer((req, res) => {
    const url = (req.url || "/").split("?")[0];
    if (url === XHTTP_PATH || url.startsWith(XHTTP_PATH + "/")) {
      const up = http.request(
        { host: "127.0.0.1", port: XHTTP_PORT, path: req.url, method: req.method, headers: req.headers },
        (upRes) => { res.writeHead(upRes.statusCode, upRes.headers); upRes.pipe(res); }
      );
      up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(up);
      return;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok\n");
  });

  server.on("upgrade", (req, socket, head) => {
    const url = (req.url || "/").split("?")[0];
    if (url !== WS_PATH) { socket.destroy(); return; }
    const up = require("net").connect(WS_PORT, "127.0.0.1", () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head && head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });

  server.listen(PORT, "0.0.0.0", () => {
    console.log(`node listening on ${PORT} ws=${WS_PATH} xhttp=${XHTTP_PATH}`);
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
