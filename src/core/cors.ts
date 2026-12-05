/**
 * Browser origin allow-list for the bridge ($SECRETS_AI_CORS_ORIGINS, comma separated).
 *
 * The bridge holds a Bearer token and can run tools on this machine, so it never answers with a
 * wildcard: "*" and anything that is not a plain http(s) origin are dropped with a warning.
 */
export interface CorsOriginList {
  origins: string[];
  rejected: Array<{ value: string; reason: string }>;
}

export function parseCorsOrigins(raw: string | undefined): CorsOriginList {
  const origins: string[] = [];
  const rejected: CorsOriginList["rejected"] = [];
  for (const part of (raw ?? "").split(",")) {
    const value = part.trim();
    if (!value) continue;
    if (value === "*" || value.includes("*")) {
      rejected.push({ value, reason: "wildcards are not allowed; list each web origin exactly" });
      continue;
    }
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      rejected.push({ value, reason: "not a URL; use scheme://host[:port], e.g. https://mercury.example.com" });
      continue;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      rejected.push({ value, reason: "only http and https origins are allowed" });
      continue;
    }
    if ((url.pathname && url.pathname !== "/") || url.search || url.hash || url.username || url.password) {
      rejected.push({ value, reason: "an origin has no path, query or credentials; use scheme://host[:port]" });
      continue;
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  return { origins, rejected };
}

/** Normalise a request's Origin header the same way (lower-case host, default port dropped). */
export function normalizeOrigin(origin: string | undefined): string | undefined {
  if (!origin || origin === "null") return undefined;
  try {
    return new URL(origin).origin;
  } catch {
    return undefined;
  }
}
