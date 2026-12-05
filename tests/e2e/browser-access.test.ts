/**
 * Browser access to the bridge: exact CORS allow-list, Private Network Access preflight,
 * and the authenticated GET /v1/info probe used by Mercury's "Connect your bridge" screen.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridge } from "../../src/bridge/server.js";
import { parseCorsOrigins } from "../../src/core/cors.js";
import type { Started } from "./helpers.js";

const FAKE_BIN = resolve(__dirname, "../fixtures/fake-opencode.mjs");
const WEB = "https://mercury.example.test";
const DEV = "http://localhost:5173";
const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

async function start(cors: string | undefined): Promise<Started> {
  return startBridge({
    port: 0,
    host: "127.0.0.1",
    workspace: tmp("sai-ws-"),
    opencodeBin: FAKE_BIN,
    quiet: true,
    lazy: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      SECRETS_AI_HOME: tmp("sai-home-"),
      ...(cors !== undefined ? { SECRETS_AI_CORS_ORIGINS: cors } : {}),
    } as NodeJS.ProcessEnv,
  });
}

const preflight = (h: Started, origin: string, pna = false) =>
  fetch(`${h.url}/v1/info`, {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
      ...(pna ? { "access-control-request-private-network": "true" } : {}),
    },
  });

afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("parseCorsOrigins", () => {
  it("keeps exact http(s) origins and normalises them", () => {
    const r = parseCorsOrigins(` ${WEB}/ , HTTP://LOCALHOST:5173,${WEB}`);
    expect(r.origins).toEqual([WEB, DEV]);
    expect(r.rejected).toEqual([]);
  });
  it("rejects wildcards, paths and non-http schemes", () => {
    const r = parseCorsOrigins("*,https://*.vercel.app,https://a.test/app,file:///x,not a url");
    expect(r.origins).toEqual([]);
    expect(r.rejected.map((x) => x.value)).toEqual(["*", "https://*.vercel.app", "https://a.test/app", "file:///x", "not a url"]);
  });
});

describe("bridge browser access", () => {
  let h: Started;
  beforeAll(async () => {
    h = await start(`${WEB},${DEV},*`);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answers a preflight from a listed origin, with the PNA opt-in when asked", async () => {
    const res = await preflight(h, WEB, true);
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(WEB);
    expect(res.headers.get("access-control-allow-private-network")).toBe("true");
    expect(res.headers.get("access-control-allow-headers")).toMatch(/authorization/);
  });

  it("omits the PNA header when the browser did not ask for it", async () => {
    const res = await preflight(h, DEV);
    expect(res.headers.get("access-control-allow-origin")).toBe(DEV);
    expect(res.headers.get("access-control-allow-private-network")).toBeNull();
  });

  it("never allows an unlisted origin, even though '*' was configured", async () => {
    const res = await preflight(h, "https://evil.example", true);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-private-network")).toBeNull();
    const get = await fetch(`${h.url}/health`, { headers: { origin: "https://evil.example" } });
    expect(get.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("GET /v1/info needs the bearer token", async () => {
    const none = await fetch(`${h.url}/v1/info`, { headers: { origin: WEB } });
    expect(none.status).toBe(401);
    expect(none.headers.get("access-control-allow-origin")).toBe(WEB);
    expect((await none.json()).error.code).toBe("unauthorized");
    const wrong = await fetch(`${h.url}/v1/info`, { headers: { origin: WEB, authorization: `Bearer ${h.token}x` } });
    expect(wrong.status).toBe(401);
  });

  it("GET /v1/info reports version, api, provider status and origin, never keys", async () => {
    const res = await fetch(`${h.url}/v1/info`, { headers: { origin: WEB, authorization: `Bearer ${h.token}` } });
    expect(res.status).toBe(200);
    const j = await res.json();
    expect(j).toMatchObject({
      ok: true,
      version: "0.3.0",
      api: 2,
      provider: "openrouter",
      providers: { openrouter: false, google: false },
      tools: { github: false, secrets: false },
      origin: { value: WEB, allowed: true },
    });
    expect(typeof j.opencode.running).toBe("boolean");
    expect(JSON.stringify(j)).not.toContain(h.token);
  });
});

describe("bridge with no browser origins", () => {
  let h: Started;
  beforeAll(async () => {
    h = await start(undefined);
  });
  afterAll(async () => {
    await h.close();
  });

  it("sends no CORS headers at all", async () => {
    const res = await preflight(h, WEB, true);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-allow-private-network")).toBeNull();
  });

  it("still serves non-browser clients with the token", async () => {
    const res = await fetch(`${h.url}/v1/info`, { headers: { authorization: `Bearer ${h.token}` } });
    expect(res.status).toBe(200);
    expect((await res.json()).origin).toEqual({ value: null, allowed: false });
  });
});

describe("planned v2 resources", () => {
  let h: Started;
  beforeAll(async () => {
    h = await start(WEB);
  });
  afterAll(async () => {
    await h.close();
  });

  it("answer 501 instead of pretending to store anything", async () => {
    for (const [method, path] of [
      ["GET", "/v1/projects"],
      ["POST", "/v1/memory"],
      ["POST", "/v1/sessions/abc/share"],
      ["POST", "/v1/connections/x/test"],
    ]) {
      const res = await fetch(h.url + path, { method, headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" }, body: method === "GET" ? undefined : "{}" });
      expect(res.status, `${method} ${path}`).toBe(501);
      expect((await res.json()).error.code).toBe("not_implemented");
    }
  });

  it("still require the token", async () => {
    const res = await fetch(`${h.url}/v1/projects`);
    expect(res.status).toBe(401);
  });
});
