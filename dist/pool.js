// src/pool.ts
import { execRemote } from "./exec.js";
import { quote } from "./shell.js";
import { HOME_CWD } from "./catalog.js";
import { poolKey } from "./ssh/config.js";
import { SshLoginError } from "./ssh/openssh.js";
async function resolveCwd(client, cwd) {
  const cd = (target) => target === HOME_CWD ? "cd -- ~" : `cd -- ${quote(target)}`;
  try {
    return { cwd: (await execRemote(client, `${cd(cwd)} && pwd -P`)).toString().trim() };
  } catch (error) {
    if (cwd === HOME_CWD) throw error;
    return { cwd: (await execRemote(client, "cd -- ~ && pwd -P")).toString().trim(), unavailableCwd: cwd };
  }
}
function createPool(deps) {
  const conns = /* @__PURE__ */ new Map();
  const pending = /* @__PURE__ */ new Map();
  async function open(parsed, key, route, signal) {
    let client;
    try {
      client = await deps.transport.login(parsed, route, signal);
    } catch (error) {
      if (error instanceof SshLoginError) {
        error.command = parsed.command;
        throw error;
      }
      throw new Error(`${error.message}
SSH command: ${parsed.command}`);
    }
    const conn = { key, parsed, client };
    conns.set(key, conn);
    client.on("close", () => {
      if (conns.get(key) !== conn) return;
      conns.delete(key);
      deps.onClose(conn);
    });
    return conn;
  }
  const connecting = (parsed, key, route, signal) => {
    const inflight = pending.get(key);
    if (inflight) return inflight;
    const next = open(parsed, key, route, signal).finally(() => pending.delete(key));
    pending.set(key, next);
    return next;
  };
  return {
    get: (key) => conns.get(key),
    /** Returns the live connection for the host, logging in (through `route`) when there is none. */
    acquire(parsed, route, signal) {
      const key = poolKey(parsed);
      return Promise.resolve(conns.get(key) ?? connecting(parsed, key, route, signal));
    },
    /** Replaces a dead connection. A connection that already differs from `stale` is returned as is. */
    reconnect(parsed, stale, route) {
      const key = poolKey(parsed);
      const current = conns.get(key);
      if (current && current.client !== stale) return Promise.resolve(current);
      if (current) {
        conns.delete(key);
        current.client.end();
      }
      return connecting(parsed, key, route);
    },
    /** Closes a connection on purpose; `onClose` is not called. The shared login stays up for other sessions. */
    close(key) {
      const conn = conns.get(key);
      conns.delete(key);
      conn?.client.end();
    },
    closeAll() {
      for (const key of [...conns.keys()]) this.close(key);
    }
  };
}
export {
  createPool,
  resolveCwd
};
