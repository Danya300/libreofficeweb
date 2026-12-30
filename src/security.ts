function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
}

export function isLoopbackHost(host: string): boolean {
  return ["localhost", "127.0.0.1", "::1"].includes(normalizeHost(host));
}

export function parseAllowedHosts(spec: string): Set<string> {
  const hosts = new Set<string>();
  for (const item of spec.split(",")) {
    const normalized = hostnameFromHostHeader(item) ?? normalizeHost(item);
    if (normalized) hosts.add(normalized);
  }
  return hosts;
}

export function buildAllowedHosts(
  bindHost: string,
  allowlistSpec: string | undefined,
): Set<string> {
  if (allowlistSpec && allowlistSpec.trim()) {
    return parseAllowedHosts(allowlistSpec);
  }
  if (!isLoopbackHost(bindHost)) return new Set(["*"]);
  return new Set(["localhost", "127.0.0.1", "::1"]);
}

export function hostnameFromHostHeader(hostHeader: string): string | null {
  const value = hostHeader.trim();
  if (!value) return null;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    const rest = value.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    const host = value.slice(1, end).toLowerCase();
    return host || null;
  }
  const match = /^([^:@/\s]+)(?::(\d{1,5}))?$/.exec(value);
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function isAllowedHost(
  hostHeader: string,
  allowedHosts: ReadonlySet<string>,
): boolean {
  if (allowedHosts.has("*")) return true;
  const hostname = hostnameFromHostHeader(hostHeader);
  return hostname !== null && allowedHosts.has(hostname);
}

export function isAllowedOrigin(
  originHeader: string | null,
  requestUrl: string,
): boolean {
  if (!originHeader) return true;
  try {
    return new URL(originHeader).origin === new URL(requestUrl).origin;
  } catch {
    return false;
  }
}

export function isStateChangingMethod(method: string): boolean {
  return !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}
