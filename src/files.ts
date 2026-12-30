function isControlChar(code: number): boolean {
  return code < 32 || code === 127;
}

function replaceControlChars(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i++) {
    result += isControlChar(text.charCodeAt(i)) ? "_" : (text[i] ?? "");
  }
  return result;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isControlChar(text.charCodeAt(i))) return true;
  }
  return false;
}

const MAX_NAME_LENGTH = 200;

function truncateFileName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : "";
  const base = ext ? name.slice(0, dot) : name;
  const room = Math.max(1, MAX_NAME_LENGTH - ext.length);
  return base.slice(0, room) + ext;
}

// Имя приходит из браузера: убираем путь, управляющие символы и опасные хвосты.
export function sanitizeFileName(input: string): string {
  const base = input.split(/[\\/]/).pop() ?? "";
  const cleaned = replaceControlChars(base)
    .trim()
    .replace(/[. ]+$/g, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return "document";
  return truncateFileName(cleaned);
}

// Проверка имени уже существующего файла в /config/Documents: без выхода из каталога.
export function isSafeExistingName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !hasControlChars(name)
  );
}
