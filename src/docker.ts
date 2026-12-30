import { CONFIG } from "./config";
import { isSafeExistingName, sanitizeFileName } from "./files";
import { MODULES, isModuleId, moduleForFile, type ModuleId } from "./modules";

const DOCS_DIR = "/config/Documents";
const decoder = new TextDecoder();
const encode = (text: string) => new TextEncoder().encode(text);

export class HttpError extends Error {
  status: number;
  code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type ExecResult = {
  ok: boolean;
  stdout: Uint8Array;
  stderr: string;
  exitCode: number;
};

async function runProcess(
  cmd: string[],
  input?: Uint8Array,
): Promise<ExecResult> {
  const proc = Bun.spawn(cmd, {
    stdin: input ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdoutBuffer, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    ok: exitCode === 0,
    stdout: new Uint8Array(stdoutBuffer),
    stderr: stderr.trim(),
    exitCode,
  };
}

export async function docker(
  args: string[],
  input?: Uint8Array,
): Promise<ExecResult> {
  return runProcess(["docker", ...args], input);
}

export async function kubectl(
  args: string[],
  input?: Uint8Array,
): Promise<ExecResult> {
  return runProcess(["kubectl", ...args], input);
}

export function decodeOutput(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

type ExecOptions = { input?: Uint8Array; root?: boolean };

export async function execInTarget(
  target: string,
  args: string[],
  options: ExecOptions = {},
): Promise<ExecResult> {
  if (CONFIG.backend === "kubernetes") {
    return kubectl(
      ["exec", "-n", CONFIG.k8sNamespace, "-i", target, "--", ...args],
      options.input,
    );
  }
  const cmd = ["exec", "-i"];
  if (options.root) cmd.push("-u", "root");
  cmd.push(target, ...args);
  return docker(cmd, options.input);
}

function streamExecCommand(target: string, args: string[]): string[] {
  if (CONFIG.backend === "kubernetes") {
    return [
      "kubectl",
      "exec",
      "-n",
      CONFIG.k8sNamespace,
      target,
      "--",
      ...args,
    ];
  }
  return ["docker", "exec", target, ...args];
}

const PROFILE_SCRIPT = `set -e
f=/config/.config/libreoffice/4/user/registrymodifications.xcu
mkdir -p /config/.config/libreoffice/4/user ${DOCS_DIR}
if ! pgrep -x soffice.bin >/dev/null 2>&1; then
  rm -f ${DOCS_DIR}/.~lock.*
fi
if [ -f "$f" ]; then
  if ! grep -q ooSetupFirstStartWizardCompleted "$f"; then
    sed -i 's#</oor:items>#<item oor:path="/org.openoffice.Setup/Product"><prop oor:name="ooSetupFirstStartWizardCompleted" oor:op="fuse"><value>true</value></prop></item></oor:items>#' "$f"
  fi
else
  cat > "$f" <<'XCU'
<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<item oor:path="/org.openoffice.Setup/Product"><prop oor:name="ooSetupFirstStartWizardCompleted" oor:op="fuse"><value>true</value></prop></item>
<item oor:path="/org.openoffice.Office.Common/Misc"><prop oor:name="FirstRun" oor:op="fuse"><value>false</value></prop></item>
</oor:items>
XCU
fi
chown -R abc:users /config/.config/libreoffice/4/user ${DOCS_DIR} 2>/dev/null || true
`;

export async function seedProfile(target: string): Promise<void> {
  const seed = await execInTarget(target, ["sh"], {
    input: encode(PROFILE_SCRIPT),
    root: true,
  });
  if (!seed.ok) {
    throw new Error(`Не удалось подготовить профиль: ${seed.stderr || "exec"}`);
  }
}

export async function waitForContainerDesktop(
  target: string,
  hostPort: number,
  desktopPath: string,
): Promise<void> {
  const deadline = Date.now() + 90_000;
  let lastError = "сессия ещё не готова";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${hostPort}${desktopPath}`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) {
        const socket = await docker([
          "exec",
          target,
          "sh",
          "-c",
          "test -S /config/.XDG/wayland-0 || test -S /config/.XDG/wayland-1",
        ]);
        if (socket.ok) return;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await Bun.sleep(1000);
  }
  throw new Error(`Рабочий стол не поднялся за 90 с: ${lastError}`);
}

export type DocItem = { name: string; size: number; modified: number };

export async function listDocuments(target: string): Promise<DocItem[]> {
  const res = await execInTarget(target, [
    "find",
    DOCS_DIR,
    "-maxdepth",
    "1",
    "-type",
    "f",
    "-exec",
    "stat",
    "-c",
    "%n\t%s\t%Y",
    "{}",
    "+",
  ]);
  if (!res.ok) {
    throw new Error(res.stderr || "Не удалось получить список файлов");
  }

  const items: DocItem[] = [];
  for (const line of decoder.decode(res.stdout).split("\n")) {
    const parts = line.split("\t");
    const full = parts[0];
    const size = parts[1];
    const modified = parts[2];
    if (!full || !size || !modified) continue;
    const name = full.slice(full.lastIndexOf("/") + 1);
    const sizeNumber = Number(size);
    const modifiedNumber = Number(modified);
    if (
      !name ||
      !Number.isFinite(sizeNumber) ||
      !Number.isFinite(modifiedNumber)
    ) {
      continue;
    }
    if (name.startsWith(".~lock.")) continue;
    items.push({ name, size: sizeNumber, modified: modifiedNumber });
  }
  return items.sort((a, b) => b.modified - a.modified);
}

const UPLOAD_SCRIPT = `set -e
tmp="$1.part.$$"
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chown abc:users "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$1"
trap - EXIT
`;

export async function writeDocumentFile(
  target: string,
  name: string,
  bytes: Uint8Array,
): Promise<void> {
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const res = await execInTarget(
    target,
    ["sh", "-c", UPLOAD_SCRIPT, "sh", `${DOCS_DIR}/${name}`],
    { input: bytes, root: true },
  );
  if (!res.ok) {
    throw new Error(res.stderr || "Не удалось сохранить файл в контейнер");
  }
}

export async function readDocumentFile(
  target: string,
  name: string,
): Promise<Uint8Array> {
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const res = await execInTarget(target, ["cat", `${DOCS_DIR}/${name}`]);
  if (!res.ok) {
    if (/no such file/i.test(res.stderr)) {
      throw new HttpError(404, "Файл не найден");
    }
    throw new Error(res.stderr || "Не удалось прочитать файл");
  }
  return res.stdout;
}

export async function documentExists(
  target: string,
  name: string,
): Promise<boolean> {
  if (!isSafeExistingName(name)) return false;
  const res = await execInTarget(target, ["test", "-f", `${DOCS_DIR}/${name}`]);
  return res.ok;
}

export async function uploadDocument(
  target: string,
  file: File,
  overwrite = false,
): Promise<DocItem[]> {
  const name = sanitizeFileName(file.name);
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const path = `${DOCS_DIR}/${name}`;

  const exists = await execInTarget(target, ["test", "-e", path]);
  if (exists.ok && !overwrite) {
    throw new HttpError(409, `Файл «${name}» уже существует`, "exists");
  }

  await writeDocumentFile(
    target,
    name,
    new Uint8Array(await file.arrayBuffer()),
  );
  return listDocuments(target);
}

export type DownloadStream = {
  stream: ReadableStream<Uint8Array>;
  size: number;
  close: () => void;
};

export async function openDownload(
  target: string,
  name: string,
): Promise<DownloadStream> {
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const path = `${DOCS_DIR}/${name}`;
  const exists = await execInTarget(target, ["test", "-f", path]);
  if (!exists.ok) throw new HttpError(404, "Файл не найден");

  const stat = await execInTarget(target, ["stat", "-c", "%s", path]);
  if (!stat.ok) {
    throw new Error(stat.stderr || "Не удалось получить размер файла");
  }
  const size = Number(decoder.decode(stat.stdout).trim());
  if (!Number.isFinite(size) || size < 0) {
    throw new Error("Некорректный размер файла");
  }

  const proc = Bun.spawn(streamExecCommand(target, ["cat", path]), {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(proc.stderr).text();
  void proc.exited.then(async (code) => {
    const message = await stderr.catch(() => "");
    if (code !== 0 && message.trim()) {
      console.error(`[download] ${message.trim()}`);
    }
  });

  return {
    stream: proc.stdout,
    size,
    close: () => proc.kill(),
  };
}

export async function deleteDocument(
  target: string,
  name: string,
): Promise<void> {
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const path = `${DOCS_DIR}/${name}`;
  const exists = await execInTarget(target, ["test", "-f", path]);
  if (!exists.ok) throw new HttpError(404, "Файл не найден");

  const res = await execInTarget(target, ["rm", "-f", path]);
  if (!res.ok) throw new Error(res.stderr || "Не удалось удалить файл");
}

const launchQueues = new Map<string, Promise<unknown>>();

function enqueue<T>(target: string, task: () => Promise<T>): Promise<T> {
  const previous = launchQueues.get(target) ?? Promise.resolve();
  const result = previous.then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  launchQueues.set(target, tail);
  void tail.then(() => {
    if (launchQueues.get(target) === tail) launchQueues.delete(target);
  });
  return result;
}

async function startDetached(
  target: string,
  mod: ModuleId,
  file?: string,
): Promise<void> {
  const path = file ? `${DOCS_DIR}/${file}` : undefined;

  if (CONFIG.backend === "kubernetes") {
    const script = path
      ? `nohup env HOME=/config XDG_RUNTIME_DIR=/config/.XDG WAYLAND_DISPLAY=wayland-0 DISPLAY=:0 soffice --${mod} --norestore --nologo "$1" >/dev/null 2>&1 </dev/null &`
      : `nohup env HOME=/config XDG_RUNTIME_DIR=/config/.XDG WAYLAND_DISPLAY=wayland-0 DISPLAY=:0 soffice --${mod} --norestore --nologo >/dev/null 2>&1 </dev/null &`;
    const args = [
      "s6-setuidgid",
      "abc",
      "sh",
      "-c",
      script,
      "sh",
      ...(path ? [path] : []),
    ];
    const res = await kubectl([
      "exec",
      "-n",
      CONFIG.k8sNamespace,
      target,
      "--",
      ...args,
    ]);
    if (!res.ok) throw new Error(res.stderr || `Не удалось открыть ${mod}`);
    return;
  }

  const args = [
    "exec",
    "-d",
    "-u",
    "abc",
    "-e",
    "HOME=/config",
    "-e",
    "XDG_RUNTIME_DIR=/config/.XDG",
    "-e",
    "WAYLAND_DISPLAY=wayland-0",
    "-e",
    "DISPLAY=:0",
    target,
    "soffice",
    `--${mod}`,
    "--norestore",
    "--nologo",
  ];
  if (path) args.push(path);
  const res = await docker(args);
  if (!res.ok) throw new Error(res.stderr || `Не удалось открыть ${mod}`);
}

export async function openModule(
  target: string,
  module: unknown,
  fileName: unknown,
): Promise<{ module: ModuleId; file?: string }> {
  let mod: ModuleId;
  let file: string | undefined;

  if (typeof fileName === "string" && fileName.length > 0) {
    if (!isSafeExistingName(fileName)) {
      throw new HttpError(400, "Недопустимое имя файла");
    }
    const exists = await execInTarget(target, [
      "test",
      "-f",
      `${DOCS_DIR}/${fileName}`,
    ]);
    if (!exists.ok) throw new HttpError(404, "Файл не найден");
    file = fileName;
  }

  if (module === undefined || module === null || module === "") {
    if (!file) throw new HttpError(400, "Укажите модуль или файл");
    mod = moduleForFile(file);
  } else if (isModuleId(module)) {
    mod = module;
  } else {
    throw new HttpError(400, "Неизвестный модуль");
  }

  return enqueue(target, async () => {
    await startDetached(target, mod, file);
    await Bun.sleep(800);
    return { module: mod, file };
  });
}

export async function closeAllApps(target: string): Promise<void> {
  return enqueue(target, async () => {
    const stop = await execInTarget(target, [
      "sh",
      "-c",
      "pkill -x soffice.bin 2>/dev/null || true; pkill -x oosplash 2>/dev/null || true",
    ]);
    if (!stop.ok) {
      throw new Error(stop.stderr || "Не удалось остановить LibreOffice");
    }

    const deadline = Date.now() + 5000;
    let alive = true;
    while (Date.now() < deadline) {
      const check = await execInTarget(target, [
        "sh",
        "-c",
        "pgrep -x soffice.bin >/dev/null 2>&1",
      ]);
      if (!check.ok) {
        alive = false;
        break;
      }
      await Bun.sleep(250);
    }
    if (alive) {
      await execInTarget(target, [
        "sh",
        "-c",
        "pkill -9 -x soffice.bin 2>/dev/null || true",
      ]);
      await Bun.sleep(300);
    }

    await execInTarget(target, ["sh", "-c", `rm -f ${DOCS_DIR}/.~lock.*`]);
  });
}

export async function readLibreOfficeVersion(target: string): Promise<string> {
  const res = await execInTarget(target, [
    "soffice",
    "--headless",
    "--version",
  ]);
  if (!res.ok) return "";
  return decoder.decode(res.stdout).split("\n")[0]?.trim() ?? "";
}

export { MODULES };
