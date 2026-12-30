import { describe, expect, test } from "bun:test";
import {
  buildAllowedHosts,
  hostnameFromHostHeader,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHost,
  isStateChangingMethod,
  parseAllowedHosts,
} from "../src/security";

describe("host allowlist", () => {
  const allowed = buildAllowedHosts("127.0.0.1", undefined);

  test("allows loopback hosts by default", () => {
    expect(isAllowedHost("localhost:8080", allowed)).toBe(true);
    expect(isAllowedHost("127.0.0.1:8080", allowed)).toBe(true);
    expect(isAllowedHost("[::1]:8080", allowed)).toBe(true);
  });

  test("rejects foreign and malformed hosts", () => {
    expect(isAllowedHost("evil.example:8080", allowed)).toBe(false);
    expect(isAllowedHost("localhost.evil.example:8080", allowed)).toBe(false);
    expect(isAllowedHost("localhost:8080@evil.example", allowed)).toBe(false);
    expect(isAllowedHost("", allowed)).toBe(false);
  });

  test("uses wildcard for non-loopback bind without allowlist", () => {
    const wildcard = buildAllowedHosts("0.0.0.0", undefined);
    expect(wildcard.has("*")).toBe(true);
    expect(isAllowedHost("anything.example", wildcard)).toBe(true);
  });

  test("explicit allowlist overrides defaults and accepts ports", () => {
    const custom = buildAllowedHosts("0.0.0.0", "loweb.local, MyHost:8080");
    expect([...custom].sort()).toEqual(["loweb.local", "myhost"]);
    expect(isAllowedHost("loweb.local:8080", custom)).toBe(true);
    expect(isAllowedHost("localhost:8080", custom)).toBe(false);
  });

  test("parses host header forms", () => {
    expect(hostnameFromHostHeader("LocalHost:8080")).toBe("localhost");
    expect(hostnameFromHostHeader("[::1]:8080")).toBe("::1");
    expect(hostnameFromHostHeader("example.com/path")).toBe(null);
    expect(hostnameFromHostHeader("user@example.com")).toBe(null);
  });

  test("detects loopback bind hosts", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
  });

  test("normalizes explicit host spec", () => {
    expect([...parseAllowedHosts(" A, [::1], host:9000 ")]).toEqual([
      "a",
      "::1",
      "host",
    ]);
  });
});

describe("origin checks", () => {
  test("allows missing and same-origin", () => {
    expect(isAllowedOrigin(null, "http://localhost:8080/api/open")).toBe(true);
    expect(
      isAllowedOrigin(
        "http://localhost:8080",
        "http://localhost:8080/api/open",
      ),
    ).toBe(true);
  });

  test("rejects foreign, null and mismatched origins", () => {
    expect(
      isAllowedOrigin("http://evil.example", "http://localhost:8080/api/open"),
    ).toBe(false);
    expect(isAllowedOrigin("null", "http://localhost:8080/api/open")).toBe(
      false,
    );
    expect(
      isAllowedOrigin(
        "https://localhost:8080",
        "http://localhost:8080/api/open",
      ),
    ).toBe(false);
    expect(
      isAllowedOrigin(
        "http://localhost:8081",
        "http://localhost:8080/api/open",
      ),
    ).toBe(false);
  });

  test("detects state-changing methods", () => {
    expect(isStateChangingMethod("POST")).toBe(true);
    expect(isStateChangingMethod("delete")).toBe(true);
    expect(isStateChangingMethod("PUT")).toBe(true);
    expect(isStateChangingMethod("GET")).toBe(false);
    expect(isStateChangingMethod("HEAD")).toBe(false);
    expect(isStateChangingMethod("OPTIONS")).toBe(false);
  });
});
