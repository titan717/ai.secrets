/**
 * `secrets-ai pair`: run the bridge on this device and print the link that pairs it with Mercury.
 * The token travels in the URL fragment, so it never reaches a server log. `--tunnel` starts a
 * cloudflared quick tunnel, which gives an https URL that phones and Safari can reach.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { findBin } from "../../agents/bins.js";
import { ensureToken } from "../../core/auth.js";
import { EXIT, flagBool, flagStr, type Ctx } from "../context.js";
import { writeln } from "../io.js";
import { loadStartBridge, parsePort, waitForSignal } from "./serve.js";

export const DEFAULT_APP_URL = "https://secretsgg.vercel.app";

export function pairLink(app: string, bridgeUrl: string, token: string): string {
  const base = app.replace(/\/+$/, "");
  return `${base}/connect#u=${encodeURIComponent(bridgeUrl)}&t=${encodeURIComponent(token)}`;
}

/**
 * Start `cloudflared tunnel --url` and resolve with the public https URL once the tunnel has a
 * registered edge connection (printing the URL earlier would hand out a link that returns 1033).
 * http2 runs over TCP 443, which works on more networks (and Termux) than the default QUIC.
 */
export function startTunnel(bin: string, target: string, timeoutMs = 45000): Promise<{ url: string; proc: ChildProcess }> {
  return new Promise((res, rej) => {
    const proc = spawn(bin, ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", target], { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    let url: string | undefined;
    let lastErr = "";
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) {
        proc.kill();
        rej(err);
      } else res({ url: url!, proc });
    };
    const timer = setTimeout(
      () => finish(new Error(url ? `the tunnel never connected to Cloudflare${lastErr ? ` (${lastErr})` : ""}. Check that this network allows outbound TCP 443 and DNS SRV lookups.` : "cloudflared did not print a tunnel URL in time")),
      timeoutMs,
    );
    const onData = (d: Buffer) => {
      buf = (buf + String(d)).slice(-16000);
      for (const line of String(d).split("\n")) if (/\bERR\b/.test(line)) lastErr = line.replace(/^.*?ERR\s*/, "").slice(0, 200);
      url ??= /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(buf)?.[0];
      if (url && /Registered tunnel connection/i.test(buf)) finish();
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    proc.on("error", (e) => finish(e));
    proc.on("exit", (code) => finish(new Error(`cloudflared exited with code ${code}${lastErr ? `: ${lastErr}` : ""}`)));
  });
}

export async function pair(ctx: Ctx): Promise<number> {
  const { io, s } = ctx;
  const port = parsePort(flagStr(ctx, "port")) ?? parsePort(io.env.PORT) ?? 8790;
  const app = flagStr(ctx, "app") ?? io.env.SECRETS_AI_APP_URL ?? DEFAULT_APP_URL;
  const ws = flagStr(ctx, "workspace");
  const token = ensureToken(io.env).token;
  const start = await loadStartBridge();
  const handle = await start({ host: "127.0.0.1", port, workspace: ws ? resolve(io.cwd, ws) : undefined, opencodeBin: flagStr(ctx, "opencode-bin"), env: io.env, quiet: true });
  let tunnel: ChildProcess | undefined;
  let publicUrl = handle.url;
  if (flagBool(ctx, "tunnel")) {
    const bin = findBin(["cloudflared"], io.env.CLOUDFLARED_BIN, io.env);
    if (!bin) {
      writeln(io.stderr, s.red("cloudflared is not installed. Install it (pkg install cloudflared, brew install cloudflared, or https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and run again."));
      await handle.close();
      return EXIT.error;
    }
    writeln(io.stderr, s.dim("Opening a private https tunnel..."));
    try {
      const t = await startTunnel(bin, handle.url);
      tunnel = t.proc;
      publicUrl = t.url;
    } catch (err) {
      writeln(io.stderr, s.red(`Could not open the tunnel: ${(err as Error).message}`));
      await handle.close();
      return EXIT.error;
    }
  }
  const link = pairLink(app, publicUrl, token);
  if (flagBool(ctx, "json")) writeln(io.stdout, JSON.stringify({ bridge: handle.url, url: publicUrl, link }));
  else {
    writeln(io.stdout, `Bridge running on ${handle.url}${tunnel ? ` and ${publicUrl}` : ""}`);
    writeln(io.stdout, "");
    writeln(io.stdout, "Open this link on the device you use Mercury on:");
    writeln(io.stdout, s.bold(link));
    writeln(io.stdout, "");
    writeln(io.stdout, s.dim("The link holds your bridge token. Treat it like a password. Rotate it any time with `secrets-ai auth rotate`."));
    if (!tunnel) writeln(io.stdout, s.dim("Using Safari or another device? Run `secrets-ai pair --tunnel` for an https link."));
    writeln(io.stdout, s.dim("Ctrl+C to stop."));
  }
  await waitForSignal();
  tunnel?.kill();
  await handle.close();
  return EXIT.ok;
}
