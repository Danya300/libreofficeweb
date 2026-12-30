import { createServer } from "node:net";
import { CONFIG } from "./config";
import * as db from "./db";
import type { User } from "./db";
import {
  HttpError,
  decodeOutput,
  docker,
  execInTarget,
  kubectl,
  readLibreOfficeVersion,
  seedProfile,
  waitForContainerDesktop,
} from "./docker";
import { MODULES } from "./modules";

export type SessionState = {
  state: "running" | "stopped";
  desktopPath?: string;
};

export type SessionStatus = SessionState & {
  version: string;
  modules: string[];
};

export function containerName(user: Pick<User, "id">): string {
  return `loweb-u-${user.id}`;
}

export function volumeName(user: Pick<User, "id">): string {
  return `loweb-data-${user.id}`;
}

export function sessionDesktopPath(user: Pick<User, "desktopToken">): string {
  return `/s/${user.desktopToken}/`;
}

const encoder = new TextEncoder();

// ---------- Docker backend helpers ----------

let imageIdCache: string | null = null;
let imagePromise: Promise<string> | null = null;

function ensureImage(): Promise<string> {
  if (imageIdCache) return Promise.resolve(imageIdCache);
  if (!imagePromise) {
    imagePromise = (async () => {
      let res = await docker([
        "image",
        "inspect",
        "-f",
        "{{.Id}}",
        CONFIG.image,
      ]);
      if (!res.ok) {
        const pull = await docker(["pull", CONFIG.image]);
        if (!pull.ok) {
          throw new Error(
            `Не удалось скачать образ: ${pull.stderr || "docker pull"}`,
          );
        }
        res = await docker(["image", "inspect", "-f", "{{.Id}}", CONFIG.image]);
        if (!res.ok) throw new Error("Образ не найден после загрузки");
      }
      imageIdCache = decodeOutput(res.stdout).trim();
      return imageIdCache;
    })().finally(() => {
      imagePromise = null;
    });
  }
  return imagePromise;
}

const pendingPorts = new Set<number>();
let allocChain: Promise<unknown> = Promise.resolve();

function withAllocLock<T>(task: () => Promise<T>): Promise<T> {
  const result = allocChain.then(task, task);
  allocChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

function allocatePort(): Promise<number> {
  return withAllocLock(async () => {
    const used = new Set<number>(pendingPorts);
    for (const row of db.listSessionRows()) {
      if (row.backend === "docker") used.add(row.upstreamPort);
    }
    for (
      let port = CONFIG.sessionPortMin;
      port <= CONFIG.sessionPortMax;
      port++
    ) {
      if (used.has(port)) continue;
      if (!(await isPortFree(port))) continue;
      pendingPorts.add(port);
      return port;
    }
    throw new Error(
      `Нет свободных портов в диапазоне ${CONFIG.sessionPortMin}-${CONFIG.sessionPortMax}`,
    );
  });
}

function releasePort(port: number): void {
  pendingPorts.delete(port);
}

const userLocks = new Map<string, Promise<unknown>>();

function withUserLock<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = userLocks.get(userId) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  userLocks.set(userId, tail);
  void tail.then(() => {
    if (userLocks.get(userId) === tail) userLocks.delete(userId);
  });
  return result;
}

// ---------- Kubernetes backend helpers ----------

type PodInfo = {
  ready: boolean;
  podIP: string;
  phase: string;
  failure?: string;
};

async function inspectPod(podName: string): Promise<PodInfo | null> {
  const res = await kubectl([
    "get",
    "pod",
    podName,
    "-n",
    CONFIG.k8sNamespace,
    "-o",
    "json",
  ]);
  if (!res.ok) return null;
  try {
    const pod = JSON.parse(decodeOutput(res.stdout)) as {
      status?: {
        phase?: string;
        podIP?: string;
        conditions?: { type?: string; status?: string }[];
        containerStatuses?: {
          state?: { waiting?: { reason?: string; message?: string } };
          lastState?: { terminated?: { reason?: string; message?: string } };
        }[];
      };
    };
    const status = pod.status ?? {};
    const ready = (status.conditions ?? []).some(
      (condition) => condition.type === "Ready" && condition.status === "True",
    );
    const container = status.containerStatuses?.[0];
    const waiting = container?.state?.waiting;
    const terminated = container?.lastState?.terminated;
    let failure: string | undefined;
    if (waiting?.reason) {
      failure = `${waiting.reason}: ${waiting.message ?? ""}`.trim();
    } else if (terminated?.reason) {
      failure = `${terminated.reason}: ${terminated.message ?? ""}`.trim();
    }
    return {
      ready,
      podIP: status.podIP ?? "",
      phase: status.phase ?? "",
      failure,
    };
  } catch {
    return null;
  }
}

const FATAL_POD_REASON =
  /ImagePullBackOff|ErrImagePull|InvalidImageName|CreateContainerConfigError|CreateContainerError|RunContainerError|CrashLoopBackOff/;

async function waitForPodReady(podName: string): Promise<string> {
  const deadline = Date.now() + 180_000;
  const startedAt = Date.now();
  let last = "pod ещё не создан";
  while (Date.now() < deadline) {
    const pod = await inspectPod(podName);
    if (pod) {
      if (pod.ready && pod.podIP) return pod.podIP;
      if (pod.phase === "Failed") {
        throw new Error(`Pod завершился с ошибкой: ${pod.failure ?? "Failed"}`);
      }
      if (
        pod.failure &&
        FATAL_POD_REASON.test(pod.failure) &&
        Date.now() - startedAt > 8000
      ) {
        throw new Error(`Не удалось запустить сессию: ${pod.failure}`);
      }
      last = pod.failure || `phase=${pod.phase || "Pending"}`;
    }
    await Bun.sleep(1000);
  }
  throw new Error(`Сессия не готова за 180 с: ${last}`);
}

async function waitForKubernetesDesktop(
  podName: string,
  podIP: string,
  desktopPath: string,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  let last = "рабочий стол ещё не готов";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://${podIP}:3000${desktopPath}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const socket = await execInTarget(podName, [
          "sh",
          "-c",
          "test -S /config/.XDG/wayland-0 || test -S /config/.XDG/wayland-1",
        ]);
        if (socket.ok) return;
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(1000);
  }
  throw new Error(`Рабочий стол не поднялся за 90 с: ${last}`);
}

function kubernetesPodManifest(fresh: User): Record<string, unknown> {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const path = sessionDesktopPath(fresh);
  const limits: Record<string, string> = {
    memory: CONFIG.sessionMemoryK8s,
  };
  if (CONFIG.sessionCpus > 0) limits.cpu = String(CONFIG.sessionCpus);

  return {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: containerName(fresh),
      namespace: CONFIG.k8sNamespace,
      labels: {
        app: "loweb-session",
        "loweb.managed": "true",
        "loweb.user": fresh.id,
      },
    },
    spec: {
      restartPolicy: "Always",
      terminationGracePeriodSeconds: 15,
      automountServiceAccountToken: false,
      containers: [
        {
          name: "session",
          image: CONFIG.image,
          imagePullPolicy: CONFIG.k8sImagePullPolicy,
          env: [
            { name: "PUID", value: "1000" },
            { name: "PGID", value: "1000" },
            { name: "TZ", value: timezone },
            { name: "LC_ALL", value: CONFIG.locale },
            { name: "SELKIES_SUBFOLDER", value: path },
            {
              name: "SELKIES_FRAME_ANCESTORS",
              value: CONFIG.sessionFrameAncestors,
            },
            {
              name: "SELKIES_ALLOWED_ORIGINS",
              value: CONFIG.sessionAllowedOrigins,
            },
          ],
          ports: [{ containerPort: 3000, name: "selkies" }],
          resources: {
            requests: {
              cpu: CONFIG.sessionCpuRequest,
              memory: CONFIG.sessionMemoryRequest,
            },
            limits,
          },
          readinessProbe: {
            httpGet: { path, port: 3000 },
            initialDelaySeconds: 2,
            periodSeconds: 2,
            failureThreshold: 60,
            timeoutSeconds: 2,
          },
          livenessProbe: {
            tcpSocket: { port: 3000 },
            initialDelaySeconds: 15,
            periodSeconds: 30,
            failureThreshold: 5,
            timeoutSeconds: 3,
          },
          volumeMounts: [{ name: "data", mountPath: "/config" }],
        },
      ],
      volumes: [
        {
          name: "data",
          persistentVolumeClaim: { claimName: volumeName(fresh) },
        },
      ],
    },
  };
}

async function startKubernetesSession(fresh: User): Promise<SessionState> {
  const podName = containerName(fresh);
  const pvcName = volumeName(fresh);
  const path = sessionDesktopPath(fresh);

  const pvc: Record<string, unknown> = {
    apiVersion: "v1",
    kind: "PersistentVolumeClaim",
    metadata: {
      name: pvcName,
      namespace: CONFIG.k8sNamespace,
      labels: { app: "loweb-session", "loweb.user": fresh.id },
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      resources: { requests: { storage: CONFIG.sessionStorage } },
      ...(CONFIG.k8sStorageClass
        ? { storageClassName: CONFIG.k8sStorageClass }
        : {}),
    },
  };
  const pvcRes = await kubectl(
    ["apply", "-f", "-"],
    encoder.encode(JSON.stringify(pvc)),
  );
  if (!pvcRes.ok) {
    throw new Error(
      `Не удалось создать PVC: ${pvcRes.stderr || "kubectl apply"}`,
    );
  }

  await kubectl([
    "delete",
    "pod",
    podName,
    "-n",
    CONFIG.k8sNamespace,
    "--ignore-not-found",
    "--grace-period=0",
    "--force",
  ]);

  const podRes = await kubectl(
    ["apply", "-f", "-"],
    encoder.encode(JSON.stringify(kubernetesPodManifest(fresh))),
  );
  if (!podRes.ok) {
    throw new Error(
      `Не удалось создать Pod: ${podRes.stderr || "kubectl apply"}`,
    );
  }

  try {
    const podIP = await waitForPodReady(podName);
    await waitForKubernetesDesktop(podName, podIP, path);
    await seedProfile(podName);
    db.setSessionRow(fresh.id, "kubernetes", podName, podIP, 3000);
    return { state: "running", desktopPath: path };
  } catch (error) {
    await kubectl([
      "delete",
      "pod",
      podName,
      "-n",
      CONFIG.k8sNamespace,
      "--ignore-not-found",
      "--grace-period=0",
    ]);
    db.deleteSessionRow(fresh.id);
    throw error;
  }
}

// ---------- Session lifecycle ----------

async function inspectSession(fresh: User): Promise<SessionState> {
  const row = db.getSessionRow(fresh.id);
  if (!row) return { state: "stopped" };
  if (row.backend !== CONFIG.backend) {
    db.deleteSessionRow(fresh.id);
    return { state: "stopped" };
  }

  if (CONFIG.backend === "docker") {
    const inspect = await docker([
      "inspect",
      "-f",
      "{{.State.Running}}",
      row.sessionRef,
    ]);
    if (!inspect.ok || decodeOutput(inspect.stdout).trim() !== "true") {
      db.deleteSessionRow(fresh.id);
      releasePort(row.upstreamPort);
      return { state: "stopped" };
    }
    return {
      state: "running",
      desktopPath: sessionDesktopPath(fresh),
    };
  }

  const pod = await inspectPod(row.sessionRef);
  if (pod?.ready && pod.podIP) {
    if (pod.podIP !== row.upstreamHost) {
      db.updateSessionUpstreamHost(fresh.id, pod.podIP);
    }
    return {
      state: "running",
      desktopPath: sessionDesktopPath(fresh),
    };
  }
  await kubectl([
    "delete",
    "pod",
    row.sessionRef,
    "-n",
    CONFIG.k8sNamespace,
    "--ignore-not-found",
    "--grace-period=0",
  ]);
  db.deleteSessionRow(fresh.id);
  return { state: "stopped" };
}

export async function getSessionState(user: User): Promise<SessionState> {
  const fresh = db.findUserById(user.id);
  if (!fresh) throw new HttpError(404, "Пользователь не найден");
  return inspectSession(fresh);
}

export function startSession(user: User): Promise<SessionState> {
  return withUserLock(user.id, async () => {
    const fresh = db.findUserById(user.id);
    if (!fresh) throw new HttpError(404, "Пользователь не найден");

    const current = await inspectSession(fresh);
    if (current.state === "running") return current;

    if (CONFIG.backend === "kubernetes") {
      return startKubernetesSession(fresh);
    }

    await ensureImage();
    const port = await allocatePort();
    const name = containerName(fresh);
    const path = sessionDesktopPath(fresh);

    try {
      await docker(["rm", "-f", name]);

      const timezone =
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const args = [
        "run",
        "-d",
        "--name",
        name,
        "--label",
        "loweb.managed=true",
        "--label",
        `loweb.user=${fresh.id}`,
        "--shm-size",
        CONFIG.sessionShm,
        "--pids-limit",
        "512",
        "--health-cmd",
        `wget -q -O /dev/null http://127.0.0.1:3000${path} || exit 1`,
        "--health-interval",
        "30s",
        "--health-timeout",
        "5s",
        "--health-retries",
        "3",
        "--health-start-period",
        "20s",
      ];
      if (CONFIG.sessionCpus > 0) {
        args.push("--cpus", String(CONFIG.sessionCpus));
      }
      if (CONFIG.sessionMemory) {
        args.push("--memory", CONFIG.sessionMemory);
      }
      args.push(
        "-e",
        "PUID=1000",
        "-e",
        "PGID=1000",
        "-e",
        `TZ=${timezone}`,
        "-e",
        `LC_ALL=${CONFIG.locale}`,
        "-e",
        `SELKIES_SUBFOLDER=${path}`,
        "-e",
        `SELKIES_FRAME_ANCESTORS=${CONFIG.sessionFrameAncestors}`,
        "-e",
        `SELKIES_ALLOWED_ORIGINS=${CONFIG.sessionAllowedOrigins}`,
        "-v",
        `${volumeName(fresh)}:/config`,
        "-p",
        `127.0.0.1:${port}:3000`,
        CONFIG.image,
      );

      const run = await docker(args);
      if (!run.ok) {
        throw new Error(
          `Не удалось запустить контейнер: ${run.stderr || "docker run"}`,
        );
      }
      await waitForContainerDesktop(name, port, path);
      await seedProfile(name);

      db.setSessionRow(fresh.id, "docker", name, "127.0.0.1", port);
      return { state: "running", desktopPath: path };
    } catch (error) {
      await docker(["rm", "-f", name]);
      db.deleteSessionRow(fresh.id);
      releasePort(port);
      throw error;
    }
  });
}

export function stopSession(user: Pick<User, "id">): Promise<void> {
  return withUserLock(user.id, async () => {
    const fresh = db.findUserById(user.id);
    const row = db.getSessionRow(user.id);

    if (CONFIG.backend === "docker") {
      const ref =
        row?.backend === "docker"
          ? row.sessionRef
          : containerName(fresh ?? user);
      await docker(["rm", "-f", ref]);
      if (row?.backend === "docker") releasePort(row.upstreamPort);
    } else {
      const ref =
        row?.backend === "kubernetes"
          ? row.sessionRef
          : containerName(fresh ?? user);
      await kubectl([
        "delete",
        "pod",
        ref,
        "-n",
        CONFIG.k8sNamespace,
        "--ignore-not-found",
        "--grace-period=10",
      ]);
    }
    db.deleteSessionRow(user.id);
  });
}

export async function reconcileSessions(
  log: (message: string) => void = () => {},
): Promise<void> {
  const expected = new Set<string>();

  for (const row of db.listSessionRows()) {
    if (row.backend !== CONFIG.backend) {
      db.deleteSessionRow(row.userId);
      log(
        `Удалена запись сессии другого бэкенда (${row.backend}) для пользователя ${row.userId}`,
      );
      continue;
    }

    if (CONFIG.backend === "docker") {
      const inspect = await docker([
        "inspect",
        "-f",
        "{{.State.Running}}",
        row.sessionRef,
      ]);
      if (inspect.ok && decodeOutput(inspect.stdout).trim() === "true") {
        expected.add(row.sessionRef);
      } else {
        db.deleteSessionRow(row.userId);
        releasePort(row.upstreamPort);
      }
      continue;
    }

    const pod = await inspectPod(row.sessionRef);
    if (pod?.ready && pod.podIP) {
      if (pod.podIP !== row.upstreamHost) {
        db.updateSessionUpstreamHost(row.userId, pod.podIP);
      }
      expected.add(row.sessionRef);
      log(`Сессия ${row.sessionRef} активна (${pod.podIP}:3000)`);
    } else {
      await kubectl([
        "delete",
        "pod",
        row.sessionRef,
        "-n",
        CONFIG.k8sNamespace,
        "--ignore-not-found",
        "--grace-period=0",
      ]);
      db.deleteSessionRow(row.userId);
    }
  }

  if (CONFIG.backend === "docker") {
    const list = await docker([
      "ps",
      "-a",
      "--filter",
      "label=loweb.managed=true",
      "--format",
      "{{.Names}}",
    ]);
    if (!list.ok) return;
    for (const rawName of decodeOutput(list.stdout).split("\n")) {
      const name = rawName.trim();
      if (!name || expected.has(name)) continue;
      await docker(["rm", "-f", name]);
      log(`Удалён лишний контейнер ${name} (том сохранён)`);
    }
    return;
  }

  const list = await kubectl([
    "get",
    "pods",
    "-n",
    CONFIG.k8sNamespace,
    "-l",
    "app=loweb-session",
    "-o",
    "json",
  ]);
  if (!list.ok) return;
  try {
    const parsed = JSON.parse(decodeOutput(list.stdout)) as {
      items?: { metadata?: { name?: string } }[];
    };
    for (const item of parsed.items ?? []) {
      const name = item.metadata?.name;
      if (!name || expected.has(name)) continue;
      await kubectl([
        "delete",
        "pod",
        name,
        "-n",
        CONFIG.k8sNamespace,
        "--ignore-not-found",
        "--grace-period=0",
      ]);
      log(`Удалён лишний pod ${name} (том сохранён)`);
    }
  } catch {
    // некорректный вывод kubectl — пропускаем очистку
  }
}

let cachedVersion = "";

export async function getSessionStatus(user: User): Promise<SessionStatus> {
  const state = await getSessionState(user);
  if (state.state === "running" && !cachedVersion) {
    cachedVersion = await readLibreOfficeVersion(containerName(user));
  }
  return {
    ...state,
    version: cachedVersion,
    modules: Object.keys(MODULES),
  };
}
