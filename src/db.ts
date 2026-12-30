import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { CONFIG } from "./config";

mkdirSync(CONFIG.dataDir, { recursive: true });
const db = new Database(join(CONFIG.dataDir, "loweb.sqlite"), {
  create: true,
});
db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  disabled INTEGER NOT NULL DEFAULT 0,
  desktop_token TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  user_id TEXT,
  action TEXT NOT NULL,
  details TEXT
);
CREATE TABLE IF NOT EXISTS user_sessions (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  backend TEXT NOT NULL,
  session_ref TEXT NOT NULL,
  upstream_host TEXT NOT NULL,
  upstream_port INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`);

// Миграция с ранней версии, где токена рабочего стола ещё не было.
const columns = db.query("PRAGMA table_info(users)").all() as {
  name: string;
}[];
if (!columns.some((column) => column.name === "desktop_token")) {
  db.exec("ALTER TABLE users ADD COLUMN desktop_token TEXT");
}
for (const row of db
  .query(
    "SELECT id FROM users WHERE desktop_token IS NULL OR desktop_token = ''",
  )
  .all() as { id: string }[]) {
  db.query("UPDATE users SET desktop_token = ? WHERE id = ?").run(
    randomBytes(24).toString("base64url"),
    row.id,
  );
}
db.exec(
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_desktop_token ON users(desktop_token)",
);

export type UserRole = "admin" | "user";

export type User = {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  disabled: boolean;
  desktopToken: string;
  createdAt: number;
};

type UserRow = {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  disabled: number;
  desktop_token: string | null;
  created_at: number;
};

function mapUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role === "admin" ? "admin" : "user",
    disabled: row.disabled === 1,
    desktopToken: row.desktop_token ?? "",
    createdAt: row.created_at,
  };
}

const selectUser = "SELECT * FROM users";

export type SessionRow = {
  userId: string;
  backend: string;
  sessionRef: string;
  upstreamHost: string;
  upstreamPort: number;
  createdAt: number;
};

type SessionRowDb = {
  user_id: string;
  backend: string;
  session_ref: string;
  upstream_host: string;
  upstream_port: number;
  created_at: number;
};

function mapSessionRow(row: SessionRowDb): SessionRow {
  return {
    userId: row.user_id,
    backend: row.backend,
    sessionRef: row.session_ref,
    upstreamHost: row.upstream_host,
    upstreamPort: row.upstream_port,
    createdAt: row.created_at,
  };
}

export function countUsers(): number {
  const row = db.query("SELECT COUNT(*) AS n FROM users").get() as {
    n: number;
  };
  return row.n;
}

export function listUsers(): User[] {
  return (db.query(`${selectUser} ORDER BY username`).all() as UserRow[]).map(
    mapUser,
  );
}

export function findUserById(id: string): User | null {
  const row = db.query(`${selectUser} WHERE id = ?`).get(id) as UserRow | null;
  return row ? mapUser(row) : null;
}

export function findUserByUsername(username: string): User | null {
  const row = db
    .query(`${selectUser} WHERE username = ?`)
    .get(username) as UserRow | null;
  return row ? mapUser(row) : null;
}

export function findUserByDesktopToken(token: string): User | null {
  const row = db
    .query(`${selectUser} WHERE desktop_token = ?`)
    .get(token) as UserRow | null;
  return row ? mapUser(row) : null;
}

export function createUser(input: {
  username: string;
  passwordHash: string;
  role: UserRole;
}): User {
  const id = randomBytes(8).toString("hex");
  const createdAt = Date.now();
  const desktopToken = randomBytes(24).toString("base64url");
  db.query(
    "INSERT INTO users (id, username, password_hash, role, disabled, desktop_token, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
  ).run(
    id,
    input.username,
    input.passwordHash,
    input.role,
    desktopToken,
    createdAt,
  );
  const user = findUserById(id);
  if (!user) throw new Error("Не удалось создать пользователя");
  return user;
}

export function setUserPassword(id: string, passwordHash: string): void {
  db.query("UPDATE users SET password_hash = ? WHERE id = ?").run(
    passwordHash,
    id,
  );
}

export function setUserRole(id: string, role: UserRole): void {
  db.query("UPDATE users SET role = ? WHERE id = ?").run(role, id);
}

export function setUserDisabled(id: string, disabled: boolean): void {
  db.query("UPDATE users SET disabled = ? WHERE id = ?").run(
    disabled ? 1 : 0,
    id,
  );
}

export function deleteUserRow(id: string): void {
  db.query("DELETE FROM users WHERE id = ?").run(id);
}

export function countEnabledAdmins(excludeId?: string): number {
  const row = excludeId
    ? (db
        .query(
          "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?",
        )
        .get(excludeId) as { n: number })
    : (db
        .query(
          "SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0",
        )
        .get() as { n: number });
  return row.n;
}

export function getSessionRow(userId: string): SessionRow | null {
  const row = db
    .query("SELECT * FROM user_sessions WHERE user_id = ?")
    .get(userId) as SessionRowDb | null;
  return row ? mapSessionRow(row) : null;
}

export function listSessionRows(): SessionRow[] {
  return (db.query("SELECT * FROM user_sessions").all() as SessionRowDb[]).map(
    mapSessionRow,
  );
}

export function setSessionRow(
  userId: string,
  backend: string,
  sessionRef: string,
  upstreamHost: string,
  upstreamPort: number,
): void {
  db.query(
    `INSERT INTO user_sessions (user_id, backend, session_ref, upstream_host, upstream_port, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       backend = excluded.backend,
       session_ref = excluded.session_ref,
       upstream_host = excluded.upstream_host,
       upstream_port = excluded.upstream_port,
       created_at = excluded.created_at`,
  ).run(userId, backend, sessionRef, upstreamHost, upstreamPort, Date.now());
}

export function updateSessionUpstreamHost(
  userId: string,
  upstreamHost: string,
): void {
  db.query("UPDATE user_sessions SET upstream_host = ? WHERE user_id = ?").run(
    upstreamHost,
    userId,
  );
}

export function deleteSessionRow(userId: string): void {
  db.query("DELETE FROM user_sessions WHERE user_id = ?").run(userId);
}

export function createAuthSession(
  tokenHash: string,
  userId: string,
  expiresAt: number,
): void {
  const now = Date.now();
  db.query("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
  db.query(
    "INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
  ).run(tokenHash, userId, now, expiresAt, now);
}

export function findAuthUser(tokenHash: string, now: number): User | null {
  const row = db
    .query(
      `SELECT u.* FROM auth_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0`,
    )
    .get(tokenHash, now) as UserRow | null;
  if (!row) return null;
  db.query(
    "UPDATE auth_sessions SET last_seen_at = ? WHERE token_hash = ? AND last_seen_at < ?",
  ).run(now, tokenHash, now - 60_000);
  return mapUser(row);
}

export function deleteAuthSession(tokenHash: string): void {
  db.query("DELETE FROM auth_sessions WHERE token_hash = ?").run(tokenHash);
}

export function deleteUserAuthSessions(
  userId: string,
  exceptTokenHash?: string,
): void {
  if (exceptTokenHash) {
    db.query(
      "DELETE FROM auth_sessions WHERE user_id = ? AND token_hash != ?",
    ).run(userId, exceptTokenHash);
  } else {
    db.query("DELETE FROM auth_sessions WHERE user_id = ?").run(userId);
  }
}

export function deleteExpiredAuthSessions(now: number): void {
  db.query("DELETE FROM auth_sessions WHERE expires_at <= ?").run(now);
}

export function addAudit(
  userId: string | null,
  action: string,
  details = "",
): void {
  db.query(
    "INSERT INTO audit_log (ts, user_id, action, details) VALUES (?, ?, ?, ?)",
  ).run(Date.now(), userId, action, details.slice(0, 500));
}
