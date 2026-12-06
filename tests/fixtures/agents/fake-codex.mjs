#!/usr/bin/env node
// Fake `codex app-server` (JSON-RPC over stdio, shapes from codex-cli 0.130 generate-ts).
if (process.argv.includes("--version")) { console.log("9.9.9 (fake)"); process.exit(0); }
import { createInterface } from "node:readline";
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const T = "01a24a2c-ddd2-7d13-979d-1577fc38c2c7";
let approvalRpc = null;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") return out({ id: m.id, result: { userAgent: "fake", codexHome: "/tmp", platformFamily: "unix", platformOs: "linux" } });
  if (m.method === "initialized") return;
  if (m.method === "model/list")
    return out({ id: m.id, result: { data: [{ id: "gpt-test", model: "gpt-test", displayName: "GPT Test", description: "Fake", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], isDefault: true }, { id: "h", model: "hidden-one", displayName: "Hidden", hidden: true, supportedReasoningEfforts: [] }] } });
  if (m.method === "thread/fork")
    return out({ id: m.id, result: { thread: { id: "fork-of-" + m.params.threadId }, model: "gpt-test", cwd: m.params.cwd } });
  if (m.method === "thread/start" || m.method === "thread/resume")
    return out({ id: m.id, result: { thread: { id: m.params.threadId ?? T }, model: "gpt-test", cwd: m.params.cwd, approvalPolicy: m.params.approvalPolicy, sandbox: { type: m.params.sandbox } } });
  if (m.method === "turn/start") {
    out({ id: m.id, result: { turn: { id: "turn1", items: [], status: "inProgress" } } });
    out({ method: "turn/started", params: { threadId: T, turn: { id: "turn1" } } });
    out({ method: "item/reasoning/summaryTextDelta", params: { threadId: T, turnId: "turn1", itemId: "r1", delta: "Plan.", summaryIndex: 0 } });
    out({ method: "item/agentMessage/delta", params: { threadId: T, turnId: "turn1", itemId: "m1", delta: "Running it." } });
    approvalRpc = 99;
    out({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId: T, turnId: "turn1", itemId: "cmd1", startedAtMs: 1, command: "npm test", cwd: "/tmp" } });
    return;
  }
  if (m.id === approvalRpc && m.result) {
    const ok = m.result.decision === "accept";
    out({ method: "item/started", params: { item: { type: "commandExecution", id: "cmd1", command: "npm test", cwd: "/tmp", status: "inProgress" }, threadId: T, turnId: "turn1" } });
    out({ method: "item/completed", params: { item: { type: "commandExecution", id: "cmd1", command: "npm test", aggregatedOutput: ok ? "pass" : "", exitCode: ok ? 0 : 1, status: "completed" }, threadId: T, turnId: "turn1" } });
    out({ method: "thread/tokenUsage/updated", params: { threadId: T, turnId: "turn1", tokenUsage: { total: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 5, totalTokens: 55, reasoningOutputTokens: 0 }, last: { inputTokens: 50, cachedInputTokens: 10, outputTokens: 5, totalTokens: 55, reasoningOutputTokens: 0 }, modelContextWindow: 200000 } } });
    out({ method: "turn/completed", params: { threadId: T, turn: { id: "turn1", items: [], status: "completed", durationMs: 12 } } });
  }
});
