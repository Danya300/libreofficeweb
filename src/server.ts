import {
  clearLoginFailures,
  clearSessionCookie,
  getAuthUser,
  hashPassword,
  hashToken,
  isSecureRequest,
  loginRateStatus,
  newSessionToken,
  recordLoginFailure,
  seedAdmin,
  sessionCookie,
  tokenHashFromRequest,
  verifyPassword,
} from "./auth";
import { ALLOWED_HOSTS, CONFIG, S3_ENABLED } from "./config";
import * as db from "./db";
import type { User } from "./db";
import { HttpError, closeAllApps } from "./docker";
import { MODULES } from "./modules";
import { ensureBucket } from "./s3";
import {
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHost,
  isStateChangingMethod,
} from "./security";
import {
  containerName,
  getSessionState,
  getSessionStatus,
  reconcileSessions,
  startSession,
  stopSession,
} from "./sessions";
import {
  deleteUserDocument,
  downloadUserDocument,
  flushUserDocuments,
  listUserDocuments,
  openUserDocument,
  syncUserDocumentsOnStart,
  uploadUserDocument,
} from "./storage";
import { passwordError, roleError, usernameError } from "./validation";

const html = await Bun.file(
  new URL("../public/index.html", import.meta.url),
).text();

if (!process.env.LO_ALLOWED_HOSTS && !isLoopbackHost(CONFIG.host)) {
  console.warn(
    "[security] HOST не loopback и LO_ALLOWED_HOSTS не задан — разрешены любые Host.",
  );
}

function secureHeaders(
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    ...extra,
  };
}

function json(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: secureHeaders({
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    }),
  });
}

function contentDisposition(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function requireJsonContentType(req: Request): void {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new HttpError(415, "Ожидается Content-Type: application/json");
  }
}

async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  requireJsonContentType(req);
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(400, "Некорректный JSON");
  }
  return body as Record<string, unknown>;
}

function publicUser(user: User): {
  id: string;
  username: string;
  role: User["role"];
} {
  return { id: user.id, username: user.username, role: user.role };
}

async function requireRunning(user: User) {
  const state = await getSessionState(user);
  if (state.state !== "running") {
    throw new HttpError(409, "Сеанс не запущен", "session_stopped");
  }
  return state;
}

async function stopUserSession(user: User): Promise<void> {
  try {
    await flushUserDocuments(user);
  } catch (error) {
    console.error(
      `[s3] Не удалось выгрузить документы перед остановкой: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await stopSession(user);
}

// ---------- Прокси рабочего стола (единый путь /s/<desktopToken>/) ----------

type ProxyData = { upstream: string };

type ProxyBridge = {
  upstream: WebSocket;
  pending: (string | Uint8Array)[];
  closed: boolean;
};

const bridges = new WeakMap<object, ProxyBridge>();

const HOP_BY_HOP_REQUEST_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "accept-encoding",
  "cookie",
  "authorization",
  "origin",
  "referer",
  "content-length",
];

const HOP_BY_HOP_RESPONSE_HEADERS = [
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
];

async function proxyDesktop(
  req: Request,
  srv: Bun.Server<ProxyData>,
  url: URL,
): Promise<Response | undefined> {
  const match = /^\/s\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(url.pathname);
  if (!match) return new Response("Not found", { status: 404 });
  const token = match[1] ?? "";
  const rest = match[2];
  if (!rest) {
    return new Response(null, {
      status: 308,
      headers: { location: `/s/${token}/${url.search}` },
    });
  }

  const target = db.findUserByDesktopToken(token);
  const user = getAuthUser(req);
  if (!target || !user || user.id !== target.id) {
    return new Response("Not found", { status: 404 });
  }
  const row = db.getSessionRow(target.id);
  if (!row || row.backend !== CONFIG.backend) {
    return new Response("Session not running", { status: 409 });
  }

  const upstreamPath = `/s/${token}${rest}`;
  const upstreamQuery = url.search;

  if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
    const origin = req.headers.get("origin");
    if (!isAllowedOrigin(origin, req.url)) {
      return new Response("Forbidden", { status: 403 });
    }
    const wsUrl = `ws://${row.upstreamHost}:${row.upstreamPort}${upstreamPath}${upstreamQuery}`;
    const upgraded = srv.upgrade(req, { data: { upstream: wsUrl } });
    if (upgraded) return undefined;
    return new Response("Upgrade failed", { status: 400 });
  }

  const headers = new Headers(req.headers);
  for (const name of HOP_BY_HOP_REQUEST_HEADERS) headers.delete(name);
  const init: RequestInit = {
    method: req.method,
    headers,
    redirect: "manual",
  };
  if (req.method !== "GET" && req.method !== "HEAD" && req.body) {
    init.body = req.body;
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(
      `http://${row.upstreamHost}:${row.upstreamPort}${upstreamPath}${upstreamQuery}`,
      init,
    );
  } catch (error) {
    console.error(
      `[proxy] Ошибка запроса к сессии: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Response("Bad gateway", { status: 502 });
  }

  const responseHeaders = new Headers(upstreamRes.headers);
  for (const name of HOP_BY_HOP_RESPONSE_HEADERS) {
    responseHeaders.delete(name);
  }
  return new Response(upstreamRes.body, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: responseHeaders,
  });
}

await seedAdmin((message) => console.log(message));
db.deleteExpiredAuthSessions(Date.now());
await reconcileSessions((message) => console.log(`[sessions] ${message}`));
if (S3_ENABLED) {
  console.log(`S3: ${CONFIG.s3Endpoint}, бакет ${CONFIG.s3Bucket}`);
  void ensureBucket()
    .then(() => console.log("[s3] Бакет готов"))
    .catch((error: unknown) =>
      console.error(
        `[s3] ${error instanceof Error ? error.message : String(error)}`,
      ),
    );
}

const server = Bun.serve<ProxyData>({
  hostname: CONFIG.host,
  port: CONFIG.appPort,
  idleTimeout: 120,
  websocket: {
    open(ws) {
      const upstream = new WebSocket(ws.data.upstream);
      upstream.binaryType = "arraybuffer";
      const bridge: ProxyBridge = { upstream, pending: [], closed: false };
      bridges.set(ws, bridge);

      upstream.onopen = () => {
        for (const message of bridge.pending) {
          try {
            upstream.send(message);
          } catch {
            // соединение закрылось
          }
        }
        bridge.pending.length = 0;
      };
      upstream.onmessage = (event) => {
        if (bridge.closed) return;
        try {
          ws.send(event.data as string | ArrayBuffer);
        } catch {
          // клиент отключился
        }
      };
      upstream.onclose = () => {
        bridge.closed = true;
        try {
          ws.close();
        } catch {
          // уже закрыт
        }
      };
      upstream.onerror = () => {
        bridge.closed = true;
        try {
          ws.close();
        } catch {
          // уже закрыт
        }
      };
    },
    message(ws, message) {
      const bridge = bridges.get(ws);
      if (!bridge || bridge.closed) return;
      if (bridge.upstream.readyState === WebSocket.OPEN) {
        try {
          bridge.upstream.send(message);
        } catch {
          // соединение закрылось
        }
      } else if (bridge.upstream.readyState === WebSocket.CONNECTING) {
        bridge.pending.push(message);
      }
    },
    close(ws) {
      const bridge = bridges.get(ws);
      if (!bridge) return;
      bridges.delete(ws);
      bridge.closed = true;
      bridge.pending.length = 0;
      try {
        bridge.upstream.close();
      } catch {
        // уже закрыт
      }
    },
  },
  async fetch(req, srv) {
    const url = new URL(req.url);
    const { pathname } = url;
    if (req.method === "GET" && pathname === "/healthz") {
      return json({ ok: true });
    }

    const host = req.headers.get("host") ?? "";
    if (!isAllowedHost(host, ALLOWED_HOSTS)) {
      return json({ error: "Недопустимый Host" }, 403);
    }
    if (
      isStateChangingMethod(req.method) &&
      !isAllowedOrigin(req.headers.get("origin"), req.url)
    ) {
      return json({ error: "Запрос с недопустимого источника" }, 403);
    }

    try {
      if (pathname.startsWith("/s/")) {
        return await proxyDesktop(req, srv, url);
      }

      if (
        req.method === "GET" &&
        (pathname === "/" || pathname === "/index.html")
      ) {
        return new Response(html, {
          headers: secureHeaders({
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
          }),
        });
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readJsonObject(req);
        const username =
          typeof body.username === "string" ? body.username.trim() : "";
        const password = typeof body.password === "string" ? body.password : "";
        if (!username || !password) {
          return json({ error: "Введите имя пользователя и пароль" }, 400);
        }
        const rateKey = username.toLowerCase();
        const rate = loginRateStatus(rateKey);
        if (!rate.allowed) {
          return json(
            {
              error: `Слишком много попыток входа. Повторите через ${Math.max(1, Math.ceil(rate.retryAfterSec / 60))} мин.`,
            },
            429,
          );
        }
        const found = db.findUserByUsername(username);
        const valid = found
          ? await verifyPassword(password, found.passwordHash)
          : false;
        if (!found || found.disabled || !valid) {
          recordLoginFailure(rateKey);
          db.addAudit(found?.id ?? null, "login_failed", username);
          return json({ error: "Неверное имя пользователя или пароль" }, 401);
        }
        clearLoginFailures(rateKey);

        const token = newSessionToken();
        const expiresAt = Date.now() + CONFIG.sessionTtlMs;
        db.createAuthSession(hashToken(token), found.id, expiresAt);
        db.addAudit(found.id, "login", "");
        return json({ user: publicUser(found) }, 200, {
          "set-cookie": sessionCookie(token, expiresAt, isSecureRequest(req)),
        });
      }

      if (pathname === "/api/auth/logout" && req.method === "POST") {
        requireJsonContentType(req);
        const tokenHash = tokenHashFromRequest(req);
        const authUser = getAuthUser(req);
        if (tokenHash) db.deleteAuthSession(tokenHash);
        if (authUser) db.addAudit(authUser.id, "logout", "");
        return json({ ok: true }, 200, {
          "set-cookie": clearSessionCookie(isSecureRequest(req)),
        });
      }

      const user = getAuthUser(req);
      if (pathname.startsWith("/api/") && !user) {
        return json({ error: "Требуется вход", code: "unauthorized" }, 401);
      }

      if (pathname === "/api/auth/me" && req.method === "GET") {
        if (!user) return json({ error: "Требуется вход" }, 401);
        return json({ user: publicUser(user) });
      }

      if (pathname.startsWith("/api/") && user) {
        if (pathname.startsWith("/api/admin/")) {
          if (user.role !== "admin") {
            return json({ error: "Доступ запрещён" }, 403);
          }

          if (pathname === "/api/admin/users" && req.method === "GET") {
            const users = db.listUsers();
            const result = await Promise.all(
              users.map(async (candidate) => ({
                ...publicUser(candidate),
                disabled: candidate.disabled,
                createdAt: candidate.createdAt,
                session: await getSessionState(candidate),
              })),
            );
            return json({ users: result });
          }

          if (pathname === "/api/admin/users" && req.method === "POST") {
            const body = await readJsonObject(req);
            const username =
              typeof body.username === "string" ? body.username.trim() : "";
            const password =
              typeof body.password === "string" ? body.password : "";
            const role = body.role ?? "user";
            const error =
              usernameError(username) ||
              passwordError(password) ||
              roleError(role);
            if (error) return json({ error }, 400);
            if (db.findUserByUsername(username)) {
              return json(
                { error: "Пользователь уже существует", code: "exists" },
                409,
              );
            }
            const passwordHash = await hashPassword(password);
            const created = db.createUser({
              username,
              passwordHash,
              role: role === "admin" ? "admin" : "user",
            });
            db.addAudit(user.id, "admin_user_create", username);
            return json({ user: publicUser(created) }, 201);
          }

          if (pathname.startsWith("/api/admin/users/")) {
            const rest = pathname.slice("/api/admin/users/".length);
            const [idPart, action] = rest.split("/");
            const targetId = decodeURIComponent(idPart ?? "");
            const target = targetId ? db.findUserById(targetId) : null;
            if (!target) return json({ error: "Пользователь не найден" }, 404);

            if (action === "stop-session" && req.method === "POST") {
              requireJsonContentType(req);
              await stopUserSession(target);
              db.addAudit(user.id, "admin_session_stop", target.username);
              return json({ ok: true, state: "stopped" });
            }

            if (!action && req.method === "PATCH") {
              const body = await readJsonObject(req);
              const changed: string[] = [];

              if ("disabled" in body && typeof body.disabled !== "boolean") {
                return json({ error: "disabled должно быть boolean" }, 400);
              }
              if ("role" in body) {
                const error = roleError(body.role);
                if (error) return json({ error }, 400);
              }
              let newPassword: string | null = null;
              if ("password" in body && body.password !== undefined) {
                const error = passwordError(body.password);
                if (error) return json({ error }, 400);
                newPassword = body.password as string;
              }

              const nextDisabled =
                typeof body.disabled === "boolean" ? body.disabled : undefined;
              const nextRole =
                body.role === "admin" || body.role === "user"
                  ? body.role
                  : undefined;

              if (nextDisabled === true && target.id === user.id) {
                return json(
                  { error: "Нельзя отключить собственную учётную запись" },
                  400,
                );
              }
              const removesEnabledAdmin =
                target.role === "admin" &&
                !target.disabled &&
                (nextDisabled === true || nextRole === "user");
              if (
                removesEnabledAdmin &&
                db.countEnabledAdmins(target.id) === 0
              ) {
                return json(
                  { error: "Нельзя оставить систему без администратора" },
                  400,
                );
              }

              if (nextDisabled !== undefined) {
                db.setUserDisabled(target.id, nextDisabled);
                changed.push("disabled");
                if (nextDisabled) {
                  db.deleteUserAuthSessions(target.id);
                  await stopUserSession(target);
                }
              }
              if (nextRole !== undefined && nextRole !== target.role) {
                db.setUserRole(target.id, nextRole);
                changed.push("role");
              }
              if (newPassword !== null) {
                db.setUserPassword(target.id, await hashPassword(newPassword));
                const currentHash =
                  target.id === user.id ? tokenHashFromRequest(req) : null;
                db.deleteUserAuthSessions(target.id, currentHash ?? undefined);
                changed.push("password");
              }

              db.addAudit(
                user.id,
                "admin_user_update",
                `${target.username}: ${changed.join(",") || "noop"}`,
              );
              return json({ ok: true, changed });
            }

            if (!action && req.method === "DELETE") {
              if (target.id === user.id) {
                return json(
                  { error: "Нельзя удалить собственную учётную запись" },
                  400,
                );
              }
              if (
                target.role === "admin" &&
                !target.disabled &&
                db.countEnabledAdmins(target.id) === 0
              ) {
                return json(
                  { error: "Нельзя оставить систему без администратора" },
                  400,
                );
              }
              await stopUserSession(target);
              db.deleteUserRow(target.id);
              db.addAudit(user.id, "admin_user_delete", target.username);
              return json({ ok: true });
            }
          }

          return json({ error: "Не найдено" }, 404);
        }

        if (pathname === "/api/session" && req.method === "GET") {
          return json(await getSessionStatus(user));
        }

        if (pathname === "/api/status" && req.method === "GET") {
          const status = await getSessionStatus(user);
          return json({
            ok: status.state === "running",
            desktop: status.state === "running",
            state: status.state,
            version: status.version,
            modules: status.modules,
            desktopPath: status.desktopPath,
          });
        }

        if (pathname === "/api/session/start" && req.method === "POST") {
          requireJsonContentType(req);
          const state = await startSession(user);
          await syncUserDocumentsOnStart(user);
          db.addAudit(user.id, "session_start", state.desktopPath ?? "");
          return json(await getSessionStatus(user));
        }

        if (pathname === "/api/session/stop" && req.method === "POST") {
          requireJsonContentType(req);
          await stopUserSession(user);
          db.addAudit(user.id, "session_stop", "");
          return json({ state: "stopped" });
        }

        if (pathname === "/api/files" && req.method === "GET") {
          await requireRunning(user);
          return json({ files: await listUserDocuments(user) });
        }

        if (pathname === "/api/files" && req.method === "POST") {
          await requireRunning(user);
          const contentLength = Number(req.headers.get("content-length") ?? "");
          const overhead = 1024 * 1024;
          if (
            Number.isFinite(contentLength) &&
            contentLength > CONFIG.maxUploadBytes + overhead
          ) {
            return json({ error: `Файл больше ${CONFIG.maxUploadMb} МБ` }, 413);
          }
          const form = await req.formData().catch(() => null);
          if (!form) {
            return json({ error: "Некорректная форма загрузки" }, 400);
          }
          const file = form.get("file");
          if (!(file instanceof File)) {
            return json({ error: "Выберите файл" }, 400);
          }
          if (file.size > CONFIG.maxUploadBytes) {
            return json({ error: `Файл больше ${CONFIG.maxUploadMb} МБ` }, 413);
          }
          const overwrite = form.get("overwrite") === "1";
          const files = await uploadUserDocument(user, file, overwrite);
          db.addAudit(user.id, "file_upload", file.name);
          return json({ files });
        }

        if (pathname.startsWith("/api/files/")) {
          const name = decodeURIComponent(pathname.slice("/api/files/".length));
          if (req.method === "GET") {
            await requireRunning(user);
            const download = await downloadUserDocument(user, name);
            const reader = download.stream.getReader();
            const body = new ReadableStream<Uint8Array>({
              async pull(controller) {
                try {
                  const { done, value } = await reader.read();
                  if (done) {
                    controller.close();
                  } else if (value) {
                    controller.enqueue(value);
                  }
                } catch (error) {
                  controller.error(error);
                }
              },
              async cancel(reason) {
                download.close();
                await reader.cancel(reason).catch(() => {});
              },
            });
            return new Response(body, {
              headers: secureHeaders({
                "content-type": "application/octet-stream",
                "content-disposition": contentDisposition(name),
                "content-length": String(download.size),
                "cache-control": "no-store",
              }),
            });
          }
          if (req.method === "DELETE") {
            await requireRunning(user);
            const files = await deleteUserDocument(user, name);
            db.addAudit(user.id, "file_delete", name);
            return json({ files });
          }
        }

        if (pathname === "/api/open" && req.method === "POST") {
          const body = await readJsonObject(req);
          await requireRunning(user);
          const { module, file } = body;
          const opened = await openUserDocument(user, module, file);
          db.addAudit(user.id, "open", opened.file ?? opened.module);
          return json({ ok: true, ...opened });
        }

        if (pathname === "/api/close-all" && req.method === "POST") {
          requireJsonContentType(req);
          await requireRunning(user);
          await closeAllApps(containerName(user));
          db.addAudit(user.id, "close_all", "");
          return json({ ok: true });
        }
      }

      return json({ error: "Не найдено" }, 404);
    } catch (error) {
      if (error instanceof HttpError) {
        return json(
          {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          },
          error.status,
        );
      }
      console.error(error);
      return json(
        { error: error instanceof Error ? error.message : String(error) },
        500,
      );
    }
  },
});

console.log(`LibreOffice Web: http://localhost:${server.port}`);
console.log(`Бэкенд сессий: ${CONFIG.backend}`);
console.log(`Модули: ${Object.keys(MODULES).join(", ")}`);
console.log(`Пользователей: ${db.countUsers()}`);

const cleanupTimer = setInterval(() => {
  try {
    db.deleteExpiredAuthSessions(Date.now());
  } catch (error) {
    console.error(error);
  }
}, 3_600_000);
cleanupTimer.unref?.();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    console.log(`\nПолучен ${signal}, останавливаю сервер…`);
    server.stop(true);
    process.exit(0);
  });
}
