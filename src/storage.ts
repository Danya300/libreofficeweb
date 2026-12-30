import { S3_ENABLED } from "./config";
import type { User } from "./db";
import {
  HttpError,
  deleteDocument,
  documentExists,
  listDocuments,
  openDownload,
  openModule,
  readDocumentFile,
  uploadDocument,
  writeDocumentFile,
  type DocItem,
  type DownloadStream,
} from "./docker";
import { isSafeExistingName, sanitizeFileName } from "./files";
import type { ModuleId } from "./modules";
import {
  S3ObjectNotFoundError,
  deleteS3Document,
  getS3DocumentBytes,
  headS3Document,
  listS3Documents,
  openS3DocumentStream,
  putS3Document,
} from "./s3";
import { containerName, getSessionState } from "./sessions";

function toItems(
  items: { name: string; size: number; modified: number }[],
): DocItem[] {
  return items.map(({ name, size, modified }) => ({
    name,
    size,
    modified,
  }));
}

async function isSessionRunning(user: User): Promise<boolean> {
  const state = await getSessionState(user);
  return state.state === "running";
}

async function uploadLocalFileToS3(
  user: User,
  target: string,
  name: string,
): Promise<void> {
  const bytes = await readDocumentFile(target, name);
  await putS3Document(user.id, name, bytes);
}

async function downloadS3FileToLocal(
  user: User,
  target: string,
  name: string,
): Promise<void> {
  const bytes = await getS3DocumentBytes(user.id, name);
  await writeDocumentFile(target, name, bytes);
}

/**
 * Выгружает в S3 локальные файлы сессии, которые новее удалённой копии
 * (или отсутствуют в S3). Вызывается перед списком/скачиванием/остановкой.
 */
export async function flushUserDocuments(user: User): Promise<void> {
  if (!S3_ENABLED) return;
  if (!(await isSessionRunning(user))) return;
  const target = containerName(user);
  const local = await listDocuments(target);
  const remote = new Map(
    (await listS3Documents(user.id)).map((item) => [item.name, item]),
  );
  for (const item of local) {
    const existing = remote.get(item.name);
    if (
      !existing ||
      existing.size !== item.size ||
      item.modified > existing.modified
    ) {
      await uploadLocalFileToS3(user, target, item.name);
    }
  }
}

/**
 * Двусторонняя сверка при старте сессии: S3 и локальная папка сливаются,
 * более новая версия побеждает; отсутствующие файлы копируются в обе стороны.
 */
export async function syncUserDocumentsOnStart(user: User): Promise<void> {
  if (!S3_ENABLED) return;
  const target = containerName(user);
  const local = new Map(
    (await listDocuments(target)).map((item) => [item.name, item]),
  );
  const remote = new Map(
    (await listS3Documents(user.id)).map((item) => [item.name, item]),
  );
  const names = new Set([...local.keys(), ...remote.keys()]);

  for (const name of names) {
    const l = local.get(name);
    const r = remote.get(name);
    if (l && !r) {
      await uploadLocalFileToS3(user, target, name);
      continue;
    }
    if (!l && r) {
      await downloadS3FileToLocal(user, target, name);
      continue;
    }
    if (!l || !r) continue;

    if (l.size === r.size) {
      if (l.modified > r.modified) {
        await uploadLocalFileToS3(user, target, name);
      } else if (r.modified > l.modified) {
        await downloadS3FileToLocal(user, target, name);
      }
    } else if (l.modified >= r.modified) {
      await uploadLocalFileToS3(user, target, name);
    } else {
      await downloadS3FileToLocal(user, target, name);
    }
  }
}

export async function listUserDocuments(user: User): Promise<DocItem[]> {
  if (!S3_ENABLED) return listDocuments(containerName(user));
  await flushUserDocuments(user);
  return toItems(await listS3Documents(user.id));
}

export async function uploadUserDocument(
  user: User,
  file: File,
  overwrite = false,
): Promise<DocItem[]> {
  const target = containerName(user);
  if (!S3_ENABLED) return uploadDocument(target, file, overwrite);

  const name = sanitizeFileName(file.name);
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const remote = await headS3Document(user.id, name);
  const localExists = await documentExists(target, name);
  if ((remote || localExists) && !overwrite) {
    throw new HttpError(409, `Файл «${name}» уже существует`, "exists");
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  // Сначала локальная копия, затем S3: время S3-объекта окажется не старее
  // локального, чтобы следующий flush не перезагружал файл повторно.
  await writeDocumentFile(target, name, bytes);
  await putS3Document(
    user.id,
    name,
    bytes,
    file.type || "application/octet-stream",
  );
  return toItems(await listS3Documents(user.id));
}

export async function downloadUserDocument(
  user: User,
  name: string,
): Promise<DownloadStream> {
  if (!S3_ENABLED) return openDownload(containerName(user), name);
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  await flushUserDocuments(user);
  try {
    return await openS3DocumentStream(user.id, name);
  } catch (error) {
    if (error instanceof S3ObjectNotFoundError) {
      throw new HttpError(404, "Файл не найден");
    }
    throw error;
  }
}

export async function deleteUserDocument(
  user: User,
  name: string,
): Promise<DocItem[]> {
  const target = containerName(user);
  if (!S3_ENABLED) {
    await deleteDocument(target, name);
    return listDocuments(target);
  }
  if (!isSafeExistingName(name)) {
    throw new HttpError(400, "Недопустимое имя файла");
  }
  const localExists = await documentExists(target, name);
  const remote = await headS3Document(user.id, name);
  if (!localExists && !remote) throw new HttpError(404, "Файл не найден");

  if (localExists) await deleteDocument(target, name);
  await deleteS3Document(user.id, name);
  return toItems(await listS3Documents(user.id));
}

export async function openUserDocument(
  user: User,
  module: unknown,
  fileName: unknown,
): Promise<{ module: ModuleId; file?: string }> {
  const target = containerName(user);
  if (!S3_ENABLED) return openModule(target, module, fileName);

  if (typeof fileName === "string" && fileName.length > 0) {
    if (!isSafeExistingName(fileName)) {
      throw new HttpError(400, "Недопустимое имя файла");
    }
    const exists = await documentExists(target, fileName);
    if (!exists) {
      const remote = await headS3Document(user.id, fileName);
      if (!remote) throw new HttpError(404, "Файл не найден");
      await downloadS3FileToLocal(user, target, fileName);
    }
  }
  return openModule(target, module, fileName);
}
