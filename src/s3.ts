import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { CONFIG, S3_ENABLED } from "./config";

export class S3ObjectNotFoundError extends Error {
  constructor() {
    super("Объект не найден в S3");
  }
}

export type S3DocItem = {
  name: string;
  size: number;
  modified: number;
  etag: string;
};

let client: S3Client | null = null;

function getClient(): S3Client {
  if (!client) {
    client = new S3Client({
      endpoint: CONFIG.s3Endpoint,
      region: CONFIG.s3Region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: CONFIG.s3AccessKey,
        secretAccessKey: CONFIG.s3SecretKey,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const candidate = error as {
    $metadata?: { httpStatusCode?: number };
    statusCode?: number;
  };
  return candidate.$metadata?.httpStatusCode ?? candidate.statusCode;
}

function nameOf(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  return (error as { name?: string; Code?: string }).name ?? "";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
  const status = statusOf(error);
  if (status === 404) return true;
  const name = nameOf(error);
  return name === "NotFound" || name === "NoSuchKey" || name === "NoSuchBucket";
}

let bucketPromise: Promise<void> | null = null;

async function prepareBucket(): Promise<void> {
  const s3 = getClient();
  const Bucket = CONFIG.s3Bucket;
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
    return;
  } catch {
    // бакета ещё нет — пробуем создать
  }
  try {
    await s3.send(new CreateBucketCommand({ Bucket }));
  } catch (error) {
    const status = statusOf(error);
    const name = nameOf(error);
    if (
      status === 409 ||
      name === "BucketAlreadyOwnedByYou" ||
      name === "BucketAlreadyExists"
    ) {
      return;
    }
    throw error;
  }
}

export function ensureBucket(): Promise<void> {
  if (!S3_ENABLED) return Promise.resolve();
  if (!bucketPromise) {
    bucketPromise = prepareBucket().catch((error) => {
      bucketPromise = null;
      throw new Error(
        `S3: не удалось подготовить бакет ${CONFIG.s3Bucket}: ${messageOf(error)}`,
        { cause: error },
      );
    });
  }
  return bucketPromise;
}

function prefixFor(userId: string): string {
  return `users/${userId}/`;
}

function keyFor(userId: string, name: string): string {
  return `${prefixFor(userId)}${name}`;
}

function nameFromKey(key: string, prefix: string): string | null {
  if (!key.startsWith(prefix)) return null;
  const name = key.slice(prefix.length);
  if (!name || name.includes("/")) return null;
  return name;
}

function cleanEtag(etag: string | undefined): string {
  return (etag ?? "").replaceAll('"', "");
}

export async function listS3Documents(userId: string): Promise<S3DocItem[]> {
  await ensureBucket();
  const s3 = getClient();
  const prefix = prefixFor(userId);
  const items: S3DocItem[] = [];
  let token: string | undefined;

  try {
    do {
      const res = await s3.send(
        new ListObjectsV2Command({
          Bucket: CONFIG.s3Bucket,
          Prefix: prefix,
          ContinuationToken: token,
          MaxKeys: 1000,
        }),
      );
      for (const object of res.Contents ?? []) {
        if (!object.Key) continue;
        const name = nameFromKey(object.Key, prefix);
        if (!name || name.startsWith(".~lock.")) continue;
        items.push({
          name,
          size: object.Size ?? 0,
          modified: Math.floor((object.LastModified?.getTime() ?? 0) / 1000),
          etag: cleanEtag(object.ETag),
        });
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);
  } catch (error) {
    throw new Error(
      `S3: не удалось получить список файлов: ${messageOf(error)}`,
      { cause: error },
    );
  }

  return items.sort((a, b) => b.modified - a.modified);
}

export async function headS3Document(
  userId: string,
  name: string,
): Promise<S3DocItem | null> {
  await ensureBucket();
  try {
    const res = await getClient().send(
      new HeadObjectCommand({
        Bucket: CONFIG.s3Bucket,
        Key: keyFor(userId, name),
      }),
    );
    return {
      name,
      size: res.ContentLength ?? 0,
      modified: Math.floor((res.LastModified?.getTime() ?? 0) / 1000),
      etag: cleanEtag(res.ETag),
    };
  } catch (error) {
    if (isNotFound(error)) return null;
    throw new Error(`S3: не удалось проверить файл: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

export async function putS3Document(
  userId: string,
  name: string,
  bytes: Uint8Array,
  contentType = "application/octet-stream",
): Promise<void> {
  await ensureBucket();
  try {
    await getClient().send(
      new PutObjectCommand({
        Bucket: CONFIG.s3Bucket,
        Key: keyFor(userId, name),
        Body: bytes,
        ContentType: contentType,
      }),
    );
  } catch (error) {
    throw new Error(`S3: не удалось сохранить файл: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

export async function getS3DocumentBytes(
  userId: string,
  name: string,
): Promise<Uint8Array> {
  await ensureBucket();
  try {
    const res = await getClient().send(
      new GetObjectCommand({
        Bucket: CONFIG.s3Bucket,
        Key: keyFor(userId, name),
      }),
    );
    if (!res.Body) throw new S3ObjectNotFoundError();
    const bytes = await res.Body.transformToByteArray();
    return new Uint8Array(bytes);
  } catch (error) {
    if (error instanceof S3ObjectNotFoundError) throw error;
    if (isNotFound(error)) throw new S3ObjectNotFoundError();
    throw new Error(`S3: не удалось прочитать файл: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

export async function openS3DocumentStream(
  userId: string,
  name: string,
): Promise<{
  stream: ReadableStream<Uint8Array>;
  size: number;
  close: () => void;
}> {
  await ensureBucket();
  try {
    const res = await getClient().send(
      new GetObjectCommand({
        Bucket: CONFIG.s3Bucket,
        Key: keyFor(userId, name),
      }),
    );
    if (!res.Body) throw new S3ObjectNotFoundError();
    const body = res.Body;
    const stream: ReadableStream<Uint8Array> =
      body instanceof ReadableStream ? body : body.transformToWebStream();
    return {
      stream,
      size: res.ContentLength ?? 0,
      close: () => {
        void stream.cancel().catch(() => {});
      },
    };
  } catch (error) {
    if (error instanceof S3ObjectNotFoundError) throw error;
    if (isNotFound(error)) throw new S3ObjectNotFoundError();
    throw new Error(`S3: не удалось скачать файл: ${messageOf(error)}`, {
      cause: error,
    });
  }
}

export async function deleteS3Document(
  userId: string,
  name: string,
): Promise<void> {
  await ensureBucket();
  try {
    await getClient().send(
      new DeleteObjectCommand({
        Bucket: CONFIG.s3Bucket,
        Key: keyFor(userId, name),
      }),
    );
  } catch (error) {
    throw new Error(`S3: не удалось удалить файл: ${messageOf(error)}`, {
      cause: error,
    });
  }
}
