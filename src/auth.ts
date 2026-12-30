import { createHash, randomBytes } from "node:crypto";
import { CONFIG } from "./config";
import * as db from "./db";
import type { User } from "./db";
import { passwordError, usernameError } from "./validation";

export const SESSION_COOKIE = "loweb_session";

export async function hashPassword(password: string): Promise<string> {
  return Bun.password.hash(password, { algorithm: "argon2id" });
}

export async function verifyPassword(
  password: string,
  hash: string,
): Promise<boolean> {
  try {
    return await Bun.password.verify(password, hash);
  } catch {
    return false;
  }
}

export function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function parseCookies(header: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

export function tokenFromRequest(req: Request): string | null {
  return parseCookies(req.headers.get("cookie"))[SESSION_COOKIE] ?? null;
}

export function tokenHashFromRequest(req: Request): string | null {
  const token = tokenFromRequest(req);
  return token ? hashToken(token) : null;
}

export function isSecureRequest(req: Request): boolean {
  if (CONFIG.cookieSecure) return true;
  if (!CONFIG.trustProxy) return false;
  const proto = (req.headers.get("x-forwarded-proto") ?? "")
    .split(",")[0]
    ?.trim();
  return proto === "https";
}

export function sessionCookie(
  token: string,
  expiresAt: number,
  secure: boolean,
): string {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export function clearSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`;
}

export function getAuthUser(req: Request): User | null {
  const tokenHash = tokenHashFromRequest(req);
  if (!tokenHash) return null;
  return db.findAuthUser(tokenHash, Date.now());
}

const attempts = new Map<string, { count: number; resetAt: number }>();
const LOGIN_WINDOW_MS = 5 * 60_000;
const LOGIN_MAX_ATTEMPTS = 10;

export function loginRateStatus(key: string): {
  allowed: boolean;
  retryAfterSec: number;
} {
  const now = Date.now();
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count < LOGIN_MAX_ATTEMPTS) {
    return { allowed: true, retryAfterSec: 0 };
  }
  return {
    allowed: false,
    retryAfterSec: Math.ceil((entry.resetAt - now) / 1000),
  };
}

export function recordLoginFailure(key: string): void {
  const now = Date.now();
  if (attempts.size > 1000) {
    for (const [entryKey, value] of attempts) {
      if (value.resetAt <= now) attempts.delete(entryKey);
    }
  }
  const entry = attempts.get(key);
  if (!entry || entry.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export function clearLoginFailures(key: string): void {
  attempts.delete(key);
}

export async function seedAdmin(
  log: (message: string) => void = () => {},
): Promise<void> {
  if (db.countUsers() > 0) return;
  const username = CONFIG.adminUser.trim();
  const userError = usernameError(username);
  if (userError) throw new Error(`LO_ADMIN_USER: ${userError}`);
  const generated = !CONFIG.adminPassword;
  const password =
    CONFIG.adminPassword ?? randomBytes(15).toString("base64url");
  const passError = passwordError(password);
  if (passError) throw new Error(`LO_ADMIN_PASSWORD: ${passError}`);

  const passwordHash = await hashPassword(password);
  const user = db.createUser({ username, passwordHash, role: "admin" });
  db.addAudit(user.id, "admin_seed", `created admin ${username}`);
  log(`[admin] Создан администратор «${username}».`);
  if (generated) {
    log(`[admin] Сгенерированный пароль: ${password}`);
  } else {
    log("[admin] Пароль администратора взят из LO_ADMIN_PASSWORD.");
  }
}
