import { Database } from "bun:sqlite";
import {
  mkdirSync,
  existsSync,
  mkdtempSync,
  chmodSync,
  linkSync,
  unlinkSync,
  rmdirSync,
} from "node:fs";
import { dirname, resolve, join } from "node:path";

export function check(db: Database) {
  if (
    (db.query("PRAGMA integrity_check").get() as { integrity_check: string })
      .integrity_check !== "ok" ||
    db.query("PRAGMA foreign_key_check").all().length
  )
    throw Error("SQLite integrity/foreign-key check failed");
  if (
    (db.query("PRAGMA user_version").get() as { user_version: number })
      .user_version !== 1
  )
    throw Error("unsupported nest schema");
  for (const name of ["topics", "posts", "participants", "events", "requests"])
    db.query(`SELECT COUNT(*) FROM ${name}`).get();
}
export function snapshot(source: string, destination: string) {
  const from = resolve(source),
    to = resolve(destination);
  if (!existsSync(from)) throw Error("source database does not exist");
  if ([to, to + "-wal", to + "-shm"].some(existsSync))
    throw Error("destination or SQLite sidecar already exists; use a new path");
  const db = new Database(from, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    check(db);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    const temporary = mkdtempSync(join(dirname(to), ".nest-snapshot-"));
    const copyPath = join(temporary, "snapshot.sqlite");
    try {
      db.query("VACUUM INTO ?").run(copyPath);
      chmodSync(copyPath, 0o600);
      const copy = new Database(copyPath, { readonly: true });
      try {
        check(copy);
      } finally {
        copy.close();
      }
      linkSync(copyPath, to); // Atomic publication; refuses an existing destination.
    } finally {
      if (existsSync(copyPath)) unlinkSync(copyPath);
      rmdirSync(temporary);
    }
    return { path: to, integrity: "ok" };
  } finally {
    db.close();
  }
}
if (import.meta.main) {
  try {
    const [command, source, target, ...extra] = process.argv.slice(2);
    if (
      !["create", "restore"].includes(command) ||
      !source ||
      !target ||
      extra.length
    )
      throw Error("bun src/snapshot.ts create|restore SOURCE NEW_DESTINATION");
    console.log(JSON.stringify(snapshot(source, target)));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}
