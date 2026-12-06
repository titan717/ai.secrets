#!/usr/bin/env node
// Fake Claude Code speaking the stream-json control protocol (shapes recorded from claude 2.1.311).
if (process.argv.includes("--version")) { console.log("9.9.9 (fake)"); process.exit(0); }
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify(args) + "\n");
const sid = (args.find((a) => a.startsWith("--session-id=")) ?? args.find((a) => a.startsWith("--resume=")) ?? "=x").split("=")[1];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let pendingPerm = null;
let interrupted = false;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request.subtype === "initialize") {
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [] } } });
    out({ type: "system", subtype: "init", cwd: process.cwd(), session_id: sid, model: "claude-test", tools: ["Bash", "Read"] });
    return;
  }
  if (m.type === "control_request" && m.request.subtype === "interrupt") {
    interrupted = true;
    out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    if (pendingPerm) pendingPerm = null;
    out({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 5, result: "interrupted", usage: { input_tokens: 1, output_tokens: 0 } });
    return;
  }
  if (m.type === "control_response" && pendingPerm && m.response.request_id === pendingPerm) {
    pendingPerm = null;
    const allowed = m.response.response.behavior === "allow";
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu_1", name: "Bash", input: { command: "echo hi" } }] }, parent_tool_use_id: null });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: allowed ? "hi\n" : "denied", is_error: !allowed } ] }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: allowed ? "Done." : "Skipped." } }, parent_tool_use_id: null });
    out({ type: "result", subtype: "success", is_error: false, duration_ms: 42, total_cost_usd: 0.0123, usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 20 } });
    return;
  }
  if (m.type === "user") {
    const text = m.message.content[0].text;
    out({ ...m, session_id: sid, isReplay: true });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Let me think." } }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } }, parent_tool_use_id: null });
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ignored" } }, parent_tool_use_id: "sub_1" });
    if (text.includes("run")) {
      pendingPerm = "perm_req_1";
      out({ type: "control_request", request_id: "perm_req_1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "echo hi" }, tool_use_id: "tu_1" } });
      return;
    }
    if (text.includes("wait")) return; // stays busy until interrupted
    out({ type: "result", subtype: "success", is_error: false, duration_ms: 7, total_cost_usd: 0.001, usage: { input_tokens: 3, output_tokens: 4 } });
  }
});
rl.on("close", () => process.exit(0));
