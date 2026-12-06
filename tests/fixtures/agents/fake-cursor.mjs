#!/usr/bin/env node
// Fake Cursor CLI print mode (stream-json + --stream-partial-output).
if (process.argv.includes("--version")) { console.log("9.9.9 (fake)"); process.exit(0); }
if (process.argv[2] === "models") { console.log("Available models\n\ncomposer-2 - Composer 2 (current)\ngpt-5.5 - GPT-5.5"); process.exit(0); }
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(args) + "\n");
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const prompt = args[args.length - 1];
const ri = args.indexOf("--resume");
const sid = ri >= 0 ? args[ri + 1] : "cur-sess-1";
out({ type: "system", subtype: "init", session_id: sid, model: "composer-test", cwd: process.cwd() });
out({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Look" }] }, timestamp_ms: 1 });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ing." }] }, timestamp_ms: 2 });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Looking." }] } });
out({ type: "tool_call", subtype: "started", call_id: "c1", tool_call: { shellToolCall: { args: { command: "ls" } } } });
out({ type: "tool_call", subtype: "completed", call_id: "c1", tool_call: { shellToolCall: { args: { command: "ls" }, result: { success: { stdout: "a.txt\n", exitCode: 0 } } } } });
out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Found a.txt" }] } });
out({ type: "result", subtype: "success", is_error: false, duration_ms: 9, session_id: sid, result: "Found a.txt" });
