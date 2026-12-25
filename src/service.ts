import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, unlinkSync, writeFileSync } from "node:fs";

export function acquireService(pidPath: string) {
  const owner = new Database(`${pidPath}.sqlite`);
  try {
    owner.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch (error) {
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new Error(`Service already owns ${pidPath}`);
    }
    throw error;
  }

  const socket = `${pidPath}.sock`;
  if (existsSync(socket) && lstatSync(socket).isSocket()) unlinkSync(socket);
  let url: string | undefined;
  let stopping = false;
  const control = Bun.serve({
    unix: socket,
    fetch(req) {
      if (req.headers.get("X-Nest-Pid") !== String(process.pid)) {
        return new Response("Service owner mismatch", { status: 409 });
      }
      if (!url || stopping) return new Response("Service unavailable", { status: 503 });
      if (req.method === "POST") setImmediate(shutdown);
      return Response.json({ pid: process.pid, url });
    },
  });
  chmodSync(socket, 0o600);

  let stop: () => void | Promise<void>;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    await stop();
    await control.stop(true);
    unlinkSync(pidPath);
    owner.close();
    process.exit(0);
  }

  return function ready(endpoint: string, onStop: typeof stop) {
    stop = onStop;
    writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    url = endpoint;
  };
}
