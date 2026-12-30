const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

export function usernameError(value: unknown): string | null {
  if (typeof value !== "string" || !USERNAME_RE.test(value)) {
    return "Имя пользователя: 3–32 символа (латиница, цифры, _ . -)";
  }
  return null;
}

export function passwordError(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 8 || value.length > 128) {
    return "Пароль: от 8 до 128 символов";
  }
  return null;
}

export function roleError(value: unknown): string | null {
  if (value !== "admin" && value !== "user") {
    return "Роль: admin или user";
  }
  return null;
}
