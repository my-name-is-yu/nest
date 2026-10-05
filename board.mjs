import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// SQLite serializes concurrent writers; no application lock or server is needed.
export function board(path) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS posts (
      id INTEGER PRIMARY KEY, author TEXT NOT NULL, body TEXT NOT NULL,
      parent INTEGER REFERENCES posts(id), created TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ); PRAGMA foreign_keys=ON;`);
  return db;
}

export function run(args, path = process.env.NEST_BOARD || '.nest/board.sqlite') {
  const [command, ...rest] = args;
  if (!['read', 'post', 'reply'].includes(command)) throw Error('Usage: node board.mjs read [id] | post author body | reply parent-id author body');
  let parent, author, body, id;
  if (command === 'read') {
    if (rest.length > 1) throw Error('read accepts at most one id');
    if (rest.length) id = Number(rest[0]);
  } else {
    if (command === 'reply') parent = Number(rest.shift());
    [author, body] = rest;
    if (rest.length !== 2 || !author?.trim() || !body?.trim()) throw Error('author and nonempty body required; quote the body');
  }
  for (const value of [parent, id]) if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw Error('id must be a positive integer');
  const db = board(path);
  try {
    if (command === 'read') return id === undefined ? db.prepare('SELECT * FROM posts ORDER BY id').all() : db.prepare('SELECT * FROM posts WHERE id=? OR parent=? ORDER BY id').all(id, id);
    const result = db.prepare('INSERT INTO posts(author,body,parent) VALUES(?,?,?)').run(author, body, parent ?? null);
    return db.prepare('SELECT * FROM posts WHERE id=?').get(result.lastInsertRowid);
  } finally { db.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  try { console.log(JSON.stringify(run(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
