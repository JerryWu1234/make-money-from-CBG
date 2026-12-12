import tls from "node:tls";
import { createHash } from "node:crypto";
import path from "node:path";
import { lstatSync, readFileSync } from "node:fs";

export function bridgeAddress(project, platform = process.platform) {
  if (platform !== "win32") return path.join(project, "data/cbg-access.sock");
  const digest = createHash("sha256")
    .update(path.win32.resolve(project).toLowerCase())
    .digest("hex");
  return "\\\\.\\pipe\\cbg-access-" + digest.slice(0, 32);
}

export function registeredKey(address, local = process.env.LOCALAPPDATA) {
  const home = path.join(local, "CBGAccess");
  const file = path.join(home, "host.json");
  try {
    if (!lstatSync(home).isDirectory() || !lstatSync(file).isFile()) return null;
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (config.socketPath === address && /^[0-9a-f]{64}$/.test(config.pipeKey))
      return Buffer.from(config.pipeKey, "hex");
  } catch {
    /* Not installed or between versions. Reject this connection. */
  }
  return null;
}

// A predictable pipe name alone never grants access to the workflow.
// Restrict TLS to a mutually authenticated PSK cipher, without certificate fallback.
const protocol = {
  minVersion: "TLSv1.2",
  maxVersion: "TLSv1.2",
  ciphers: "PSK-AES256-GCM-SHA384",
};
export function pipeServer(address, accept, key = registeredKey) {
  return tls.createServer(
    {
      ...protocol,
      handshakeTimeout: 3000,
      pskCallback: (_socket, identity) => (identity === "cbg-host" ? key(address) : null),
    },
    accept,
  );
}
export function connectPipe(address, secret) {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("Missing native bridge key");
  return tls.connect({
    ...protocol,
    path: address,
    pskCallback: () => ({ identity: "cbg-host", psk: Buffer.from(secret, "hex") }),
    // PSK authenticates both peers without an X.509 certificate or hostname.
    checkServerIdentity: () => undefined,
  });
}
