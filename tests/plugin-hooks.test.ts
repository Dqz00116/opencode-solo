import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import plugin, { sanitizeJsonMetadata } from "../src/index";
import { createHarness } from "./helpers";

function assertStrictSchemaJson(value: unknown, trail = "$"): void {
  if (value === null) return;
  const t = typeof value;
  if (t === "string" || t === "boolean") return;
  if (t === "number") {
    expect(Number.isFinite(value), `${trail} must be a finite number, got ${String(value)}`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      expect(value[i] !== undefined, `${trail}[${i}] must not be undefined`).toBe(true);
      assertStrictSchemaJson(value[i], `${trail}[${i}]`);
    }
    return;
  }
  if (t === "object") {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      expect(val !== undefined, `${trail}.${key} must not be undefined`).toBe(true);
      assertStrictSchemaJson(val, `${trail}.${key}`);
    }
    return;
  }
  throw new Error(`${trail} has non-JSON value of type ${t}`);
}

const EXPECTED_TOOLS = [
  "solo_check",
  "solo_evidence",
  "solo_peek",
  "solo_snapshot",
  "solo_status",
  "solo_verdict",
];

describe("Solo v3 plugin hook contract", () => {
  test("Plugin.define preserves id/setup and default plugin is opencode-solo", () => {
    const sample = Plugin.define({ id: "sample-plugin", setup: () => {} });
    expect(sample.id).toBe("sample-plugin");
    expect(typeof sample.setup).toBe("function");
    expect(plugin.id).toBe("opencode-solo");
    expect(typeof plugin.setup).toBe("function");
  });

  test("tool transform is synchronous/replayable and registers all solo_* tools", async () => {
    const harness = await createHarness();
    try {
      expect([...harness.tools.keys()].sort()).toEqual(EXPECTED_TOOLS);
      expect(harness.transformReturnKinds).toEqual(["sync"]);
      const firstReplay = harness.replayToolTransforms();
      const secondReplay = harness.replayToolTransforms();
      expect(firstReplay).toEqual(EXPECTED_TOOLS);
      expect(secondReplay).toEqual(EXPECTED_TOOLS);
      for (const name of EXPECTED_TOOLS) {
        const tool = harness.tools.get(name)!;
        expect(typeof tool.description).toBe("string");
        expect(tool.description.length).toBeGreaterThan(20);
        expect(tool.input?.type).toBe("object");
        expect(tool.options?.namespace).toBe("solo");
        expect(typeof tool.execute).toBe("function");
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("registers permission, tool, session and shell hooks", async () => {
    const harness = await createHarness();
    try {
      expect(harness.hooks.permission.has("evaluate")).toBe(true);
      expect(harness.hooks.tool.has("execute.before")).toBe(true);
      expect(harness.hooks.tool.has("execute.after")).toBe(true);
      expect(harness.hooks.session.has("context")).toBe(true);
      expect(harness.hooks.session.has("experimental.model.resolve")).toBe(true);
      expect(harness.hooks.session.has("experimental.idle")).toBe(true);
      expect(harness.hooks.session.has("prompt")).toBe(true);
      expect(harness.hooks.shell.has("create.before")).toBe(true);
    } finally {
      await harness.cleanup();
    }
  });

  test("setup returns an idempotent cleanup that disposes all registrations", async () => {
    const harness = await createHarness();
    try {
      const total = harness.registrationCount();
      expect(total).toBeGreaterThanOrEqual(8);
      const before = harness.disposeCalls();
      await harness.pluginCleanup();
      const afterFirst = harness.disposeCalls();
      expect(afterFirst - before).toBe(total);
      await harness.pluginCleanup();
      expect(harness.disposeCalls()).toBe(afterFirst);
    } finally {
      await harness.cleanup();
    }
  });

  test("all solo_* tools and execute.after metadata conform strictly to Schema.Json (no undefined/NaN/Infinity)", async () => {
    const sanitized = sanitizeJsonMetadata({
      ok: "yes",
      missing: undefined,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      negInfVal: Number.NEGATIVE_INFINITY,
      nested: { keep: 1, drop: undefined, arr: [1, undefined, Number.NaN, { a: undefined, b: true }] },
    });
    assertStrictSchemaJson(sanitized);
    expect("missing" in sanitized).toBe(false);
    expect(sanitized.nanVal).toBeNull();
    expect(sanitized.infVal).toBeNull();
    expect(sanitized.negInfVal).toBeNull();
    expect("drop" in sanitized.nested).toBe(false);
    expect(sanitized.nested.arr).toEqual([1, null, null, { b: true }]);

    const harness = await createHarness();
    try {
      const samplePath = path.join(harness.projectDir, "src/sample.ts");
      fs.mkdirSync(path.dirname(samplePath), { recursive: true });
      fs.writeFileSync(samplePath, "export const n = 1;\nexport const m = 2;\n");

      const peekOk = await harness.executeTool("solo_peek", { path: "src/sample.ts", start_line: 1, max_lines: 10 });
      assertStrictSchemaJson(peekOk.metadata, "solo_peek.ok");

      const peekMissing = await harness.executeTool("solo_peek", { path: "" });
      assertStrictSchemaJson(peekMissing.metadata, "solo_peek.invalid");

      const checkOk = await harness.executeTool("solo_check", { command: "printf 'all green\\n'" });
      expect(checkOk.metadata.exitCode).toBe(0);
      expect("failureSignature" in checkOk.metadata).toBe(false);
      assertStrictSchemaJson(checkOk.metadata, "solo_check.exit0");

      const checkFail = await harness.executeTool("solo_check", {
        command: "node -e \"console.error('boom'); process.exit(1)\"",
      });
      expect(checkFail.metadata.exitCode).toBe(1);
      expect(typeof checkFail.metadata.failureSignature).toBe("string");
      assertStrictSchemaJson(checkFail.metadata, "solo_check.exit1");

      const evRes = await harness.executeTool(
        "solo_evidence",
        {
          slices: [{ path: "src/sample.ts", start_line: 1, end_line: 2 }],
        },
        { agent: "recon" },
      );
      expect("note" in evRes.metadata.slices[0]).toBe(false);
      assertStrictSchemaJson(evRes.metadata, "solo_evidence");

      const snapCap = await harness.executeTool("solo_snapshot", {
        action: "capture",
        turn_id: "json_turn",
        paths: ["src/sample.ts"],
      });
      assertStrictSchemaJson(snapCap.metadata, "solo_snapshot.capture");

      const snapVer = await harness.executeTool("solo_snapshot", { action: "verify", turn_id: "json_turn" });
      assertStrictSchemaJson(snapVer.metadata, "solo_snapshot.verify");

      const snapMissing = await harness.executeTool("solo_snapshot", { action: "verify", turn_id: "no_such_turn" });
      assertStrictSchemaJson(snapMissing.metadata, "solo_snapshot.verify_missing");

      const snapRb = await harness.executeTool("solo_snapshot", { action: "rollback", turn_id: "json_turn" });
      assertStrictSchemaJson(snapRb.metadata, "solo_snapshot.rollback");

      const verdictRes = await harness.executeTool(
        "solo_verdict",
        {
          mode: "adversarial",
          status: "PASS",
          findings: [{ severity: "minor", detail: "no issues" }],
        },
        { agent: "auditor" },
      );
      assertStrictSchemaJson(verdictRes.metadata, "solo_verdict");

      const statusRes = await harness.executeTool("solo_status", { phase: "verify", note: "schema check" });
      assertStrictSchemaJson(statusRes.metadata, "solo_status");

      // execute.after appendResultText must sanitize pre-existing and added metadata
      const beforeEv = await harness.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: { agent: "worker", description: "edit sample", prompt: "Update `src/sample.ts`." },
        sessionID: "ses_json_parent",
        agent: "solo",
        messageID: "msg_json",
        id: "call_json_worker",
        codemode: false,
      });
      const afterEv = await harness.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: beforeEv.input,
        sessionID: "ses_json_parent",
        agent: "solo",
        messageID: "msg_json",
        id: "call_json_worker",
        codemode: false,
        status: "completed",
        result: {
          content: "Finished synchronously",
          metadata: { sessionID: "ses_json_child", staleField: undefined, badNum: Number.NaN },
        },
      });
      assertStrictSchemaJson(afterEv.result.metadata, "execute.after.subagent");
      expect("staleField" in afterEv.result.metadata).toBe(false);
      expect(afterEv.result.metadata.badNum).toBeNull();
    } finally {
      await harness.cleanup();
    }
  });

  test("async background subagent launch registers child session without premature ZERO_FILE_MUTATION and verifies on experimental.idle", async () => {
    const harness = await createHarness();
    try {
      const targetPath = path.join(harness.projectDir, "src/app.ts");
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, "export const version = 1;\n");

      const before1 = await harness.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: { agent: "worker", description: "bump version", prompt: "Update `src/app.ts` to version = 2." },
        sessionID: "ses_async_parent",
        agent: "solo",
        messageID: "msg_async_1",
        id: "call_async_worker_1",
        codemode: false,
      });

      const after1 = await harness.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: before1.input,
        sessionID: "ses_async_parent",
        agent: "solo",
        messageID: "msg_async_1",
        id: "call_async_worker_1",
        codemode: false,
        status: "completed",
        result: {
          content: "The subagent is working in the background (sessionID: ses_child123)",
          metadata: {},
        },
      });

      expect(String(after1.result.content)).not.toContain("ZERO_FILE_MUTATION");
      expect(String(after1.result.content)).not.toContain("[RUNTIME_RECEIPT]");
      expect(after1.result.metadata.zeroFileMutation).toBeUndefined();

      // ses_child123 must already be registered as a valid child session
      const warmCheck = await harness.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: {
          agent: "recon",
          description: "warm check",
          prompt: "Check status.",
          sessionID: "ses_child123",
        },
        sessionID: "ses_async_parent",
        agent: "solo",
        messageID: "msg_async_warm",
        id: "call_async_warm",
        codemode: false,
      });
      expect(warmCheck.input.sessionID).toBe("ses_child123");
      expect(String(warmCheck.input.prompt)).not.toContain("[SESSION_SANITIZED]");

      const statusBeforeIdle = await harness.executeTool(
        "solo_status",
        {},
        { sessionID: "ses_async_parent" },
      );
      expect(statusBeforeIdle.metadata.circuit_breaker.worker_failure_count).toBe(0);
      expect(statusBeforeIdle.metadata.latest_snapshot).toBeNull();

      // Worker edits file in the background before going idle
      fs.writeFileSync(targetPath, "export const version = 2;\n");

      await harness.fireHook("session", "experimental.idle", {
        sessionID: "ses_child123",
        background: [],
      });

      const statusAfterIdle = await harness.executeTool(
        "solo_status",
        {},
        { sessionID: "ses_async_parent" },
      );
      assertStrictSchemaJson(statusAfterIdle.metadata, "solo_status.after_idle");
      expect(statusAfterIdle.metadata.latest_snapshot).not.toBeNull();
      expect(statusAfterIdle.metadata.latest_snapshot.turnId).toBe("call_async_worker_1");
      expect(statusAfterIdle.metadata.latest_snapshot.childSessionID).toBe("ses_child123");
      expect(statusAfterIdle.metadata.latest_snapshot.zeroFileMutation).toBe(false);
      expect(statusAfterIdle.metadata.latest_snapshot.changedFiles).toBe(1);
      expect(statusAfterIdle.metadata.circuit_breaker.worker_failure_count).toBe(0);

      // solo_snapshot verify can verify via the bound child sessionID
      const verifyByChild = await harness.executeTool("solo_snapshot", {
        action: "verify",
        turn_id: "ses_child123",
      });
      assertStrictSchemaJson(verifyByChild.metadata, "solo_snapshot.verify_by_child");
      expect(verifyByChild.metadata.turnFound).toBe(true);
      expect(verifyByChild.metadata.zeroFileMutation).toBe(false);
      expect(verifyByChild.metadata.changedFiles).toEqual(["src/app.ts"]);

      // Second async launch where worker makes NO edits before going idle
      const before2 = await harness.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: { agent: "worker", description: "noop edit", prompt: "Touch `src/app.ts`." },
        sessionID: "ses_async_parent",
        agent: "solo",
        messageID: "msg_async_2",
        id: "call_async_worker_2",
        codemode: false,
      });

      const after2 = await harness.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: before2.input,
        sessionID: "ses_async_parent",
        agent: "solo",
        messageID: "msg_async_2",
        id: "call_async_worker_2",
        codemode: false,
        status: "completed",
        result: {
          content: "The subagent is working in the background (sessionID: ses_child456)",
          metadata: {},
        },
      });
      expect(String(after2.result.content)).not.toContain("ZERO_FILE_MUTATION");

      await harness.fireHook("session", "experimental.idle", {
        sessionID: "ses_child456",
        background: [],
      });

      const statusAfterZeroMutationIdle = await harness.executeTool(
        "solo_status",
        {},
        { sessionID: "ses_async_parent" },
      );
      assertStrictSchemaJson(statusAfterZeroMutationIdle.metadata, "solo_status.after_zero_idle");
      expect(statusAfterZeroMutationIdle.metadata.latest_snapshot.childSessionID).toBe("ses_child456");
      expect(statusAfterZeroMutationIdle.metadata.latest_snapshot.zeroFileMutation).toBe(true);
      expect(statusAfterZeroMutationIdle.metadata.circuit_breaker.worker_failure_count).toBe(1);
    } finally {
      await harness.cleanup();
    }
  });
});
