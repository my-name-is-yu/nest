import { acquireService } from "./service.ts";
import { resolve } from "node:path";
import { Dispatcher } from "./dispatcher.ts";
import { ensureAdminToken, getNestPaths } from "./paths.ts";
import { createNestServer } from "./server.ts";
import { NestStore } from "./store.ts";

function parseArgs(argv: string[]) {
  const opts = {
    host: process.env.NEST_HOST || "127.0.0.1",
    port: Number(process.env.NEST_PORT || "7431"),
    publicUrl: process.env.NEST_PUBLIC_URL || null as string | null,
    enableRex: process.env.NEST_NO_REX !== "1",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--host" && argv[i + 1]) opts.host = argv[++i];
    else if (a === "--port" && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === "--public-url" && argv[i + 1]) opts.publicUrl = argv[++i];
    else if (a === "--no-rex") opts.enableRex = false;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const paths = getNestPaths();
  const ready = acquireService(paths.pidPath);
  const adminToken = ensureAdminToken(paths);
  const store = new NestStore(paths.dbPath);

  const connectHost = opts.host === "0.0.0.0" ? "127.0.0.1" : opts.host;
  const nestUrl = process.env.NEST_URL || `http://${connectHost}:${opts.port}`;
  const nestBin = resolve(import.meta.dir, "../bin/nest");

  const dispatcher = new Dispatcher(store, paths, nestUrl, nestBin, {
    enableRex: opts.enableRex,
    publicNestUrl: opts.publicUrl,
  });

  const server = createNestServer({
    host: opts.host,
    port: opts.port,
    adminToken,
    store,
    dispatcher,
    paths,
  });

  const runtimeStatus = await dispatcher.start();
  ready(`http://${connectHost}:${server.port}`, async () => {
    dispatcher.stop();
    await server.stop(true);
    store.close();
  });
  console.log(
    JSON.stringify({
      event: "nestd.started",
      pid: process.pid,
      url: `http://${opts.host}:${server.port}`,
      db: paths.dbPath,
      harnesses_config: paths.harnessesPath,
      rex: runtimeStatus.rex,
    }),
  );
}

main().catch((err) => {
  console.error("nestd fatal:", err);
  process.exit(1);
});
