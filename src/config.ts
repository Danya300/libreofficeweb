import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildAllowedHosts } from "./security";

function intEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  return Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function detectBackend(): "docker" | "kubernetes" {
  const raw = (process.env.LO_BACKEND ?? "").toLowerCase();
  if (raw === "kubernetes" || raw === "k8s") return "kubernetes";
  if (raw === "docker") return "docker";
  if (process.env.KUBERNETES_SERVICE_HOST) return "kubernetes";
  return "docker";
}

function detectNamespace(): string {
  if (process.env.LO_K8S_NAMESPACE) return process.env.LO_K8S_NAMESPACE;
  try {
    const ns = readFileSync(
      "/var/run/secrets/kubernetes.io/serviceaccount/namespace",
      "utf8",
    ).trim();
    if (ns) return ns;
  } catch {
    // не внутри кластера
  }
  return "default";
}

const APP_PORT = intEnv("PORT", 8080);
const MAX_UPLOAD_MB_RAW = Number(process.env.LO_MAX_UPLOAD_MB ?? 200);
const MAX_UPLOAD_MB =
  Number.isFinite(MAX_UPLOAD_MB_RAW) && MAX_UPLOAD_MB_RAW > 0
    ? MAX_UPLOAD_MB_RAW
    : 200;
const SESSION_CPUS_RAW = Number(process.env.LO_SESSION_CPUS ?? 2);

export const CONFIG = {
  host: process.env.HOST ?? "127.0.0.1",
  appPort: APP_PORT,
  backend: detectBackend(),
  image:
    process.env.LO_IMAGE ??
    "lscr.io/linuxserver/libreoffice@sha256:a3e02547e8946c06e89d18e9ca64d17c6fd628b7f3240eddc67b7acced04686e",
  locale: process.env.LO_LOCALE ?? "ru_RU.UTF-8",
  dataDir: process.env.LO_DATA_DIR ?? join(import.meta.dir, "..", "data"),
  maxUploadMb: MAX_UPLOAD_MB,
  maxUploadBytes: Math.floor(MAX_UPLOAD_MB * 1024 * 1024),
  sessionCpus:
    Number.isFinite(SESSION_CPUS_RAW) && SESSION_CPUS_RAW > 0
      ? SESSION_CPUS_RAW
      : 0,
  sessionMemory: process.env.LO_SESSION_MEMORY ?? "2g",
  sessionShm: process.env.LO_SESSION_SHM ?? "512m",
  sessionPortMin: intEnv("LO_SESSION_PORT_MIN", 31000),
  sessionPortMax: intEnv("LO_SESSION_PORT_MAX", 31999),
  sessionFrameAncestors: process.env.LO_SESSION_FRAME_ANCESTORS ?? "self",
  sessionAllowedOrigins:
    process.env.LO_DESKTOP_ORIGINS ??
    `http://localhost:${APP_PORT},http://127.0.0.1:${APP_PORT}`,
  k8sNamespace: detectNamespace(),
  k8sStorageClass: process.env.LO_K8S_STORAGE_CLASS ?? "",
  k8sImagePullPolicy: process.env.LO_K8S_IMAGE_PULL_POLICY ?? "IfNotPresent",
  sessionStorage: process.env.LO_SESSION_STORAGE ?? "2Gi",
  sessionCpuRequest: process.env.LO_SESSION_CPU_REQUEST ?? "250m",
  sessionMemoryRequest: process.env.LO_SESSION_MEMORY_REQUEST ?? "512Mi",
  sessionMemoryK8s: process.env.LO_SESSION_K8S_MEMORY ?? "2Gi",
  cookieSecure: process.env.LO_COOKIE_SECURE === "true",
  trustProxy: process.env.LO_TRUST_PROXY === "true",
  sessionTtlMs: intEnv("LO_SESSION_TTL_HOURS", 24 * 7) * 3_600_000,
  adminUser: process.env.LO_ADMIN_USER ?? "admin",
  adminPassword: process.env.LO_ADMIN_PASSWORD,
  allowedHostsSpec: process.env.LO_ALLOWED_HOSTS,
  s3Endpoint: process.env.S3_ENDPOINT ?? "",
  s3Bucket: process.env.S3_BUCKET ?? "loweb",
  s3Region: process.env.S3_REGION ?? "us-east-1",
  s3AccessKey: process.env.S3_ACCESS_KEY ?? "",
  s3SecretKey: process.env.S3_SECRET_KEY ?? "",
};

export const S3_ENABLED = Boolean(
  CONFIG.s3Endpoint && CONFIG.s3AccessKey && CONFIG.s3SecretKey,
);

export const ALLOWED_HOSTS = buildAllowedHosts(
  CONFIG.host,
  CONFIG.allowedHostsSpec,
);
