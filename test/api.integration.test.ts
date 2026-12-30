import { afterAll, beforeAll, describe, expect, test } from "bun:test";

const base = process.env.LO_TEST_URL?.replace(/\/$/, "");
const adminUsername = process.env.LO_TEST_ADMIN_USER ?? "admin";
const adminPassword = process.env.LO_TEST_ADMIN_PASSWORD ?? "";
const suite = base && adminPassword ? describe : describe.skip;

type Client = {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  cookie: () => string;
};

function createClient(url: string): Client {
  let cookie = "";
  return {
    fetch: async (path, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set("cookie", cookie);
      const res = await fetch(`${url}${path}`, {
        ...init,
        headers,
        redirect: "manual",
      });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        const pair = setCookie.split(";")[0] ?? "";
        cookie = pair.endsWith("=") ? "" : pair;
      }
      return res;
    },
    cookie: () => cookie,
  };
}

function jsonRequest(method: string, body: unknown = {}): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

suite("многопользовательский HTTP API", () => {
  const url = base ?? "http://127.0.0.1:8080";
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const userAName = `loweb_a_${suffix}`;
  const userBName = `loweb_b_${suffix}`;
  const userPassword = `Test-pass-${suffix}`;
  const admin = createClient(url);
  const clientA = createClient(url);
  const clientB = createClient(url);
  let userAId = "";
  let userBId = "";
  let fileA = "";
  let fileB = "";

  beforeAll(async () => {
    const login = await admin.fetch(
      "/api/auth/login",
      jsonRequest("POST", {
        username: adminUsername,
        password: adminPassword,
      }),
    );
    expect(login.status).toBe(200);

    for (const [name, assign] of [
      [userAName, (id: string) => (userAId = id)],
      [userBName, (id: string) => (userBId = id)],
    ] as const) {
      const created = await admin.fetch(
        "/api/admin/users",
        jsonRequest("POST", {
          username: name,
          password: userPassword,
          role: "user",
        }),
      );
      expect(created.status).toBe(201);
      const body = (await created.json()) as { user: { id: string } };
      assign(body.user.id);
    }

    for (const [client, name] of [
      [clientA, userAName],
      [clientB, userBName],
    ] as const) {
      const loginUser = await client.fetch(
        "/api/auth/login",
        jsonRequest("POST", { username: name, password: userPassword }),
      );
      expect(loginUser.status).toBe(200);
    }
  });

  afterAll(async () => {
    for (const id of [userAId, userBId]) {
      if (!id) continue;
      await admin
        .fetch(`/api/admin/users/${encodeURIComponent(id)}/stop-session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
        .catch(() => {});
      await admin
        .fetch(`/api/admin/users/${encodeURIComponent(id)}`, {
          method: "DELETE",
        })
        .catch(() => {});
    }
    await admin
      .fetch("/api/auth/logout", jsonRequest("POST", {}))
      .catch(() => {});
  });

  test("rejects unauthenticated access, foreign Origin and non-JSON", async () => {
    const anonymous = await fetch(`${url}/api/files`);
    expect(anonymous.status).toBe(401);

    const foreignOrigin = await admin.fetch("/api/open", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://evil.example",
      },
      body: JSON.stringify({ module: "writer" }),
    });
    expect(foreignOrigin.status).toBe(403);

    const notJson = await admin.fetch("/api/open", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ module: "writer" }),
    });
    expect(notJson.status).toBe(415);

    const forbiddenAdmin = await clientA.fetch("/api/admin/users");
    expect(forbiddenAdmin.status).toBe(403);

    const badLogin = await createClient(url).fetch(
      "/api/auth/login",
      jsonRequest("POST", { username: userAName, password: "wrong-password" }),
    );
    expect(badLogin.status).toBe(401);
  });

  test("admin validates users and lists sessions", async () => {
    const duplicate = await admin.fetch(
      "/api/admin/users",
      jsonRequest("POST", {
        username: userAName,
        password: userPassword,
        role: "user",
      }),
    );
    expect(duplicate.status).toBe(409);

    const badPassword = await admin.fetch(
      "/api/admin/users",
      jsonRequest("POST", {
        username: `${userAName}x`,
        password: "short",
        role: "user",
      }),
    );
    expect(badPassword.status).toBe(400);

    const list = await admin.fetch("/api/admin/users");
    expect(list.status).toBe(200);
    const body = (await list.json()) as {
      users: {
        id: string;
        username: string;
        role: string;
        session: { state: string };
      }[];
    };
    const createdA = body.users.find((user) => user.id === userAId);
    const createdB = body.users.find((user) => user.id === userBId);
    expect(createdA?.username).toBe(userAName);
    expect(createdB?.username).toBe(userBName);
    expect(createdA?.role).toBe("user");
  });

  test("user session starts, proxy requires owner cookie, files work", async () => {
    const stopped = await clientA.fetch("/api/session");
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { state: string }).state).toBe("stopped");

    const started = await clientA.fetch(
      "/api/session/start",
      jsonRequest("POST"),
    );
    expect(started.status).toBe(200);
    const session = (await started.json()) as {
      state: string;
      desktopPath: string;
    };
    expect(session.state).toBe("running");
    expect(session.desktopPath.startsWith("/s/")).toBe(true);

    const desktopUrl = `${url}${session.desktopPath}`;
    const noCookie = await fetch(desktopUrl);
    expect(noCookie.status).toBe(404);
    const foreignCookie = await fetch(desktopUrl, {
      headers: { cookie: clientB.cookie() },
    });
    expect(foreignCookie.status).toBe(404);
    const owner = await clientA.fetch(session.desktopPath);
    expect(owner.status).toBe(200);
    expect(await owner.text()).toContain("Selkies");

    const name = `contract-${suffix}.txt`;
    const upload = (text: string, overwrite = false) => {
      const form = new FormData();
      form.append("file", new Blob([text], { type: "text/plain" }), name);
      if (overwrite) form.append("overwrite", "1");
      return clientA.fetch("/api/files", { method: "POST", body: form });
    };

    const created = await upload("first version");
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as {
      files: { name: string }[];
    };
    expect(createdBody.files.some((file) => file.name === name)).toBe(true);

    const downloaded = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
    );
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe("first version");

    const duplicate = await upload("first version");
    expect(duplicate.status).toBe(409);
    expect(((await duplicate.json()) as { code: string }).code).toBe("exists");

    const overwritten = await upload("second version", true);
    expect(overwritten.status).toBe(200);
    const afterOverwrite = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
    );
    expect(await afterOverwrite.text()).toBe("second version");

    const noSession = await clientB.fetch("/api/files");
    expect(noSession.status).toBe(409);
    expect(((await noSession.json()) as { code: string }).code).toBe(
      "session_stopped",
    );

    const opened = await clientA.fetch(
      "/api/open",
      jsonRequest("POST", { file: name }),
    );
    expect(opened.status).toBe(200);
    expect(((await opened.json()) as { module: string }).module).toBe("writer");

    const closed = await clientA.fetch("/api/close-all", jsonRequest("POST"));
    expect(closed.status).toBe(200);

    const deleted = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    const missing = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    expect(missing.status).toBe(404);
  }, 120_000);

  test("two users get isolated sessions and see only their own files", async () => {
    const startedB = await clientB.fetch(
      "/api/session/start",
      jsonRequest("POST"),
    );
    expect(startedB.status).toBe(200);
    const sessionB = (await startedB.json()) as {
      state: string;
      desktopPath: string;
    };
    expect(sessionB.state).toBe("running");

    const sessionA = (await (await clientA.fetch("/api/session")).json()) as {
      state: string;
      desktopPath: string;
    };
    expect(sessionA.state).toBe("running");
    expect(sessionA.desktopPath).not.toBe(sessionB.desktopPath);
    expect((await clientA.fetch(sessionA.desktopPath)).status).toBe(200);
    expect((await clientB.fetch(sessionA.desktopPath)).status).toBe(404);

    fileA = `a-${suffix}.txt`;
    fileB = `b-${suffix}.txt`;
    const uploadAs = (client: Client, name: string, text: string) => {
      const form = new FormData();
      form.append("file", new Blob([text], { type: "text/plain" }), name);
      return client.fetch("/api/files", { method: "POST", body: form });
    };
    expect((await uploadAs(clientA, fileA, "A data")).status).toBe(200);
    expect((await uploadAs(clientB, fileB, "B data")).status).toBe(200);

    const listA = (await (await clientA.fetch("/api/files")).json()) as {
      files: { name: string }[];
    };
    const listB = (await (await clientB.fetch("/api/files")).json()) as {
      files: { name: string }[];
    };
    expect(listA.files.some((file) => file.name === fileA)).toBe(true);
    expect(listA.files.some((file) => file.name === fileB)).toBe(false);
    expect(listB.files.some((file) => file.name === fileB)).toBe(true);
    expect(listB.files.some((file) => file.name === fileA)).toBe(false);

    const crossA = await clientA.fetch(
      `/api/files/${encodeURIComponent(fileB)}`,
    );
    expect(crossA.status).toBe(404);
    const crossB = await clientB.fetch(
      `/api/files/${encodeURIComponent(fileA)}`,
    );
    expect(crossB.status).toBe(404);

    expect(
      (
        await clientA.fetch(`/api/files/${encodeURIComponent(fileA)}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await clientB.fetch(`/api/files/${encodeURIComponent(fileB)}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(200);

    for (const client of [clientA, clientB]) {
      const stopped = await client.fetch(
        "/api/session/stop",
        jsonRequest("POST"),
      );
      expect(stopped.status).toBe(200);
      const state = (await (await client.fetch("/api/session")).json()) as {
        state: string;
      };
      expect(state.state).toBe("stopped");
    }
  }, 150_000);

  test("document persists across session stop and start", async () => {
    const startedFirst = await clientA.fetch(
      "/api/session/start",
      jsonRequest("POST"),
    );
    expect(startedFirst.status).toBe(200);

    const name = `persist-${suffix}.txt`;
    const content = "persisted document";
    const form = new FormData();
    form.append("file", new Blob([content], { type: "text/plain" }), name);
    const uploaded = await clientA.fetch("/api/files", {
      method: "POST",
      body: form,
    });
    expect(uploaded.status).toBe(200);

    const stoppedFirst = await clientA.fetch(
      "/api/session/stop",
      jsonRequest("POST"),
    );
    expect(stoppedFirst.status).toBe(200);

    const startedSecond = await clientA.fetch(
      "/api/session/start",
      jsonRequest("POST"),
    );
    expect(startedSecond.status).toBe(200);

    const listed = (await (await clientA.fetch("/api/files")).json()) as {
      files: { name: string }[];
    };
    expect(listed.files.some((file) => file.name === name)).toBe(true);

    const downloaded = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
    );
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(content);

    const deleted = await clientA.fetch(
      `/api/files/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    const stoppedSecond = await clientA.fetch(
      "/api/session/stop",
      jsonRequest("POST"),
    );
    expect(stoppedSecond.status).toBe(200);
  }, 240_000);
});
