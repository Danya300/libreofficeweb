import { describe, expect, test } from "bun:test";
import { passwordError, roleError, usernameError } from "../src/validation";

describe("validation", () => {
  test("username rules", () => {
    expect(usernameError("alice")).toBeNull();
    expect(usernameError("user.name-1_ok")).toBeNull();
    expect(usernameError("ab")).not.toBeNull();
    expect(usernameError("имя")).not.toBeNull();
    expect(usernameError("bad name")).not.toBeNull();
    expect(usernameError("a".repeat(33))).not.toBeNull();
    expect(usernameError(123)).not.toBeNull();
  });

  test("password rules", () => {
    expect(passwordError("12345678")).toBeNull();
    expect(passwordError("short")).not.toBeNull();
    expect(passwordError("x".repeat(129))).not.toBeNull();
    expect(passwordError(null)).not.toBeNull();
  });

  test("role rules", () => {
    expect(roleError("admin")).toBeNull();
    expect(roleError("user")).toBeNull();
    expect(roleError("root")).not.toBeNull();
    expect(roleError(undefined)).not.toBeNull();
  });
});
