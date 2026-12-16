import { describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkHighRiskMutation, detectDaemonFdLeakRisk, filterOutput } from "../src/index";
import { createHarness } from "./helpers";

function sha256(data: string | Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function writeProjectFile(dir: string, rel: string, content: string | Buffer): string {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function resultText(result: any): string {
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map((p: any) => (p && typeof p === "object" && typeof p.text === "string" ? p.text : ""))
      .join("\n");
  }
  return "";
}

describe("Solo v3 empirical regressions R1-R10", () => {
  test("R1: Windows/PowerShell-safe output filtering via solo_check filter_pattern + tail_lines", async () => {
    const h = await createHarness();
    try {
      const res = await h.executeTool("solo_check", {
        command: "printf 'alpha\\nERROR beta\\nINFO gamma\\nERROR delta\\n'",
        filter_pattern: "ERROR",
        tail_lines: 1,
      });
      expect(res.metadata.exitCode).toBe(0);
      expect(res.metadata.totalLines).toBe(4);
      expect(res.metadata.matchedLines).toBe(2);
      expect(res.metadata.returnedLines).toBe(1);
      expect(res.metadata.lines).toEqual(["ERROR delta"]);
      expect(resultText(res)).toContain("ERROR delta");
      expect(resultText(res)).not.toContain("INFO gamma");
      expect(resultText(res)).not.toContain("ERROR beta");

      const tailed = await h.executeTool("solo_check", {
        command: "printf 'one\\ntwo\\nthree\\nfour\\n'",
        tail_lines: 2,
      });
      expect(tailed.metadata.lines).toEqual(["three", "four"]);
      expect(tailed.metadata.matchedLines).toBe(4);

      const psLines = filterOutput(
        "File src\\a.ps1:10:12\nerror CS1002: ; expected\n",
        "Select-String: warning line\n",
        "error",
        10,
      );
      expect(psLines.lines).toEqual(["error CS1002: ; expected"]);
      expect(psLines.matchedLines).toBe(1);
      expect(h.tools.get("solo_check")!.description).toContain("Select-String");
      expect(h.tools.get("solo_check")!.description).toContain("Get-Content -Tail");
    } finally {
      await h.cleanup();
    }
  });

  test("R2: solo_peek exact <=80-line windows, 3-call quota, call #4 redirects to @recon", async () => {
    const h = await createHarness();
    try {
      const content =
        Array.from({ length: 200 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`).join("\n") + "\n";
      writeProjectFile(h.projectDir, "big.txt", content);
      writeProjectFile(h.projectDir, ".env", "SECRET=top-secret\n");

      const r1 = await h.executeTool("solo_peek", {
        path: "big.txt",
        start_line: 5,
        max_lines: 3,
      });
      expect(r1.metadata.blocked).toBe(false);
      expect(r1.metadata.startLine).toBe(5);
      expect(r1.metadata.endLine).toBe(7);
      expect(resultText(r1)).toContain("5: line 005");
      expect(resultText(r1)).toContain("7: line 007");
      expect(resultText(r1)).not.toContain("4: line 004");

      const r2 = await h.executeTool("solo_peek", {
        path: "big.txt",
        start_line: 1,
        max_lines: 200,
      });
      expect(r2.metadata.blocked).toBe(false);
      expect(r2.metadata.linesReturned).toBe(80);
      expect(r2.metadata.peekCount).toBe(2);

      const r3 = await h.executeTool("solo_peek", {
        path: "big.txt",
        start_line: 90,
        max_lines: 10,
      });
      expect(r3.metadata.blocked).toBe(false);
      expect(r3.metadata.peekCount).toBe(3);
      expect(r3.metadata.remainingPeeks).toBe(0);

      const r4 = await h.executeTool("solo_peek", { path: "big.txt", start_line: 1 });
      expect(r4.metadata.blocked).toBe(true);
      expect(r4.metadata.reason).toBe("PEEK_QUOTA_EXCEEDED");
      expect(r4.metadata.remainingPeeks).toBe(0);
      expect(resultText(r4)).toContain("@recon");

      await h.fireHook("session", "prompt", {
        sessionID: "ses_test_root",
        prompt: { text: "start a new turn" },
        delivery: "queue",
        messageID: "msg_r2_new",
      });

      const secret = await h.executeTool("solo_peek", { path: ".env", max_lines: 5 });
      expect(secret.metadata.blocked).toBe(true);
      expect(secret.metadata.reason).toBe("SECRET_FILE");

      const r5 = await h.executeTool("solo_peek", {
        path: "big.txt",
        start_line: 1,
        max_lines: 3,
      });
      expect(r5.metadata.blocked).toBe(false);
      expect(r5.metadata.peekCount).toBe(1);

      // Missing file & workspace traversal must not consume peek quota
      const missing = await h.executeTool("solo_peek", { path: "does-not-exist.txt" });
      expect(missing.metadata.reason).toBe("READ_ERROR");
      expect(missing.metadata.peekCount).toBe(1);

      const traversal = await h.executeTool("solo_peek", { path: "../../etc/hostname" });
      expect(traversal.metadata.blocked).toBe(true);
      expect(traversal.metadata.reason).toBe("WORKSPACE_BOUNDARY");

      // Symlinks inside projectDir pointing to /etc/hostname or .env must be blocked via canonical realpath
      fs.symlinkSync("/etc/hostname", path.join(h.projectDir, "link_hostname"));
      fs.symlinkSync(path.join(h.projectDir, ".env"), path.join(h.projectDir, "link_secret"));
      const symOutside = await h.executeTool("solo_peek", { path: "link_hostname" });
      expect(symOutside.metadata.blocked).toBe(true);
      expect(symOutside.metadata.reason).toBe("WORKSPACE_BOUNDARY");
      const symSecret = await h.executeTool("solo_peek", { path: "link_secret" });
      expect(symSecret.metadata.blocked).toBe(true);
      expect(symSecret.metadata.reason).toBe("SECRET_FILE");

      // Out-of-bounds start_line formats empty range cleanly
      const oob = await h.executeTool("solo_peek", { path: "big.txt", start_line: 999, max_lines: 5 });
      expect(oob.metadata.blocked).toBe(false);
      expect(oob.metadata.linesReturned).toBe(0);
      expect(resultText(oob)).toContain("empty range (start_line 999 > total_lines 200)");
    } finally {
      await h.cleanup();
    }
  });

  test("R3: pre-edit snapshot detects zero-byte phantom worker edit and injects ZERO_FILE_MUTATION receipt", async () => {
    const h = await createHarness();
    try {
      const fooPath = writeProjectFile(h.projectDir, "src/foo.ts", "export const value = 1;\n");

      const beforeEvent = await h.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: { agent: "worker", description: "fix foo", prompt: "Fix `src/foo.ts` to export 42." },
        sessionID: "ses_parent_r3",
        agent: "solo",
        messageID: "msg_r3",
        id: "call_worker_r3_1",
        codemode: false,
      });
      expect(fs.readFileSync(fooPath, "utf8")).toContain("value = 1");

      const afterEvent = await h.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: beforeEvent.input,
        sessionID: "ses_parent_r3",
        agent: "solo",
        messageID: "msg_r3",
        id: "call_worker_r3_1",
        codemode: false,
        status: "completed",
        result: {
          content: "Done! I updated src/foo.ts in two places.",
          metadata: { sessionID: "ses_child_r3_1" },
        },
      });
      const text = resultText(afterEvent.result);
      expect(text).toContain("[RUNTIME_RECEIPT]");
      expect(text).toContain("ZERO_FILE_MUTATION");
      expect(afterEvent.result.metadata.zeroFileMutation).toBe(true);
      expect(afterEvent.result.metadata.runtimeReceipt.zeroFileMutation).toBe(true);

      const beforeEvent2 = await h.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: { agent: "worker", description: "fix foo for real", prompt: "Change `src/foo.ts` value to 42." },
        sessionID: "ses_parent_r3",
        agent: "solo",
        messageID: "msg_r3b",
        id: "call_worker_r3_2",
        codemode: false,
      });
      expect(beforeEvent2.input).toBeDefined();
      fs.writeFileSync(fooPath, "export const value = 42;\n");
      const afterEvent2 = await h.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: beforeEvent2.input,
        sessionID: "ses_parent_r3",
        agent: "solo",
        messageID: "msg_r3b",
        id: "call_worker_r3_2",
        codemode: false,
        status: "completed",
        result: { content: "Updated value to 42.", metadata: { sessionID: "ses_child_r3_2" } },
      });
      const text2 = resultText(afterEvent2.result);
      expect(text2).toContain("[RUNTIME_RECEIPT]");
      expect(text2).not.toContain("ZERO_FILE_MUTATION");
      expect(afterEvent2.result.metadata.zeroFileMutation).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("R4: VCS-agnostic atomic byte rollback without .git and mass-deletion alert", async () => {
    const h = await createHarness();
    try {
      const iniOriginal =
        Array.from({ length: 20 }, (_, i) => `[/Section${i}]\nKey${i}=Value${i}`).join("\n") + "\n";
      const iniPath = writeProjectFile(h.projectDir, "Config/DefaultEngine.ini", iniOriginal);
      const binOriginal = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13, 80, 75, 3, 4]);
      const binPath = writeProjectFile(h.projectDir, "Config/Binary.dat", binOriginal);

      expect(fs.existsSync(path.join(h.projectDir, ".git"))).toBe(false);

      const cap = await h.executeTool("solo_snapshot", {
        action: "capture",
        turn_id: "r4_turn",
        paths: ["Config/DefaultEngine.ini", "Config/Binary.dat"],
      });
      expect(cap.metadata.files.length).toBe(2);
      expect(cap.metadata.files[0].sha256).toBe(sha256(iniOriginal));
      expect(cap.metadata.files[1].sha256).toBe(sha256(binOriginal));

      const originalLines = iniOriginal.split("\n");
      fs.writeFileSync(iniPath, originalLines.slice(0, 5).join("\n") + "\n");
      fs.writeFileSync(binPath, Buffer.from([9, 9, 9, 9]));

      const ver = await h.executeTool("solo_snapshot", {
        action: "verify",
        turn_id: "r4_turn",
      });
      expect(ver.metadata.changedFiles).toContain("Config/DefaultEngine.ini");
      expect(ver.metadata.changedFiles).toContain("Config/Binary.dat");
      expect(ver.metadata.massDeletionWarning).toBe(true);
      expect(ver.metadata.linesDeleted).toBeGreaterThanOrEqual(15);
      expect(resultText(ver)).toContain("MASS_DELETION_WARNING");
      expect(ver.metadata.zeroFileMutation).toBe(false);

      const rb = await h.executeTool("solo_snapshot", {
        action: "rollback",
        turn_id: "r4_turn",
      });
      expect(rb.metadata.turnFound).toBe(true);
      expect(rb.metadata.restored.length).toBe(2);
      expect(rb.metadata.durationMs).toBeLessThan(5000);
      expect(fs.readFileSync(iniPath).equals(Buffer.from(iniOriginal))).toBe(true);
      expect(fs.readFileSync(binPath).equals(binOriginal)).toBe(true);
      expect(fs.existsSync(path.join(h.projectDir, ".git"))).toBe(false);

      await h.executeTool("solo_snapshot", {
        action: "capture",
        turn_id: "r4_new",
        paths: ["New/report.ini"],
      });
      const newPath = writeProjectFile(h.projectDir, "New/report.ini", "created by worker\n");
      const newVer = await h.executeTool("solo_snapshot", {
        action: "verify",
        turn_id: "r4_new",
      });
      expect(newVer.metadata.createdFiles).toContain("New/report.ini");
      const newRb = await h.executeTool("solo_snapshot", {
        action: "rollback",
        turn_id: "r4_new",
      });
      expect(newRb.metadata.removed).toContain("New/report.ini");
      expect(fs.existsSync(newPath)).toBe(false);
      // Empty newly-created parent directory should be pruned on rollback
      expect(fs.existsSync(path.join(h.projectDir, "New"))).toBe(false);

      // File replaced by a directory on disk still rolls back cleanly with no leftover .tmp files
      await h.executeTool("solo_snapshot", {
        action: "capture",
        turn_id: "r4_dir_replace",
        paths: ["Config/DefaultEngine.ini"],
      });
      fs.rmSync(iniPath, { force: true });
      fs.mkdirSync(iniPath, { recursive: true });
      fs.writeFileSync(path.join(iniPath, "junk.txt"), "junk");
      const dirRb = await h.executeTool("solo_snapshot", {
        action: "rollback",
        turn_id: "r4_dir_replace",
      });
      expect(dirRb.metadata.restored).toContain("Config/DefaultEngine.ini");
      expect(fs.statSync(iniPath).isFile()).toBe(true);
      expect(fs.readFileSync(iniPath).equals(Buffer.from(iniOriginal))).toBe(true);
      const leftovers = fs
        .readdirSync(path.dirname(iniPath))
        .filter((f) => f.startsWith(".solo-rollback-"));
      expect(leftovers).toEqual([]);
    } finally {
      await h.cleanup();
    }
  });

  test("R5: high-risk VCS and binary asset interlock sets ask and blocks unauthorized tool calls", async () => {
    const h = await createHarness();
    try {
      const dangerousCommands = [
        'svn commit -m "done"',
        'git commit -m "done"',
        "git push origin v2",
        "git -C . commit -m 'bypass'",
        "git -c user.name=a push origin main",
        "svn --username bob commit -m 'bypass'",
        "bash -c 'git push origin main'",
        "echo $(svn commit -m 'sub')",
        "svn revert -R .",
        "git reset --hard HEAD~1",
        "rm Content/Hero.uasset",
        "Remove-Item Content/Maps/Main.umap",
        "cp /tmp/fake.uasset Content/Hero.uasset",
        "find . -name '*.uasset' -delete",
        "python3 -c \"import os; os.remove('Content/Hero.uasset')\"",
        "echo '{}' > ~/.config/opencode/opencode.jsonc",
      ];
      for (const command of dangerousCommands) {
        expect(checkHighRiskMutation(command).highRisk).toBe(true);
        const permEvent: Record<string, any> = {
          sessionID: "ses_auth_r5",
          agent: "worker",
          action: "shell",
          resources: [command],
          effect: "allow",
        };
        await h.fireHook("permission", "evaluate", permEvent);
        expect(permEvent.effect).toBe("ask");
        expect(String(permEvent.message)).toContain("HIGH_RISK_INTERLOCK");

        const beforeEvent = {
          tool: "shell",
          input: { command },
          sessionID: "ses_auth_r5",
          agent: "worker",
          messageID: "msg_r5",
          id: `call_r5_${dangerousCommands.indexOf(command)}`,
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", beforeEvent)).rejects.toThrow(
          "HIGH_RISK_INTERLOCK",
        );
      }

      const patchDelete = {
        tool: "patch",
        input: {
          patchText: "*** Begin Patch\n*** Delete File: Content/Hero.uasset\n*** End Patch",
        },
        sessionID: "ses_auth_r5",
        agent: "worker",
        messageID: "msg_r5",
        id: "call_r5_patch",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", patchDelete)).rejects.toThrow(
        "HIGH_RISK_INTERLOCK",
      );

      const editAssetByFilePath = {
        tool: "edit",
        input: { filePath: "Content/Hero.uasset", oldString: "a", newString: "b" },
        sessionID: "ses_auth_r5",
        agent: "worker",
        messageID: "msg_r5",
        id: "call_r5_edit_filepath",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", editAssetByFilePath)).rejects.toThrow(
        "HIGH_RISK_INTERLOCK",
      );

      const permAssetEdit = {
        sessionID: "ses_auth_r5",
        agent: "worker",
        action: "edit",
        resources: ["Content/Hero.uasset"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", permAssetEdit);
      expect(permAssetEdit.effect).toBe("ask");

      await h.fireHook("session", "prompt", {
        sessionID: "ses_auth_r5",
        prompt: { text: "Tests pass; please git commit and git push the changes." },
        delivery: "queue",
        messageID: "msg_r5_prompt",
      });

      const permCommit = {
        sessionID: "ses_auth_r5",
        agent: "worker",
        action: "shell",
        resources: ['git commit -m "done"'],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", permCommit);
      expect(permCommit.effect).toBe("allow");

      const beforeAuthorized = {
        tool: "shell",
        input: { command: 'git commit -m "done"' },
        sessionID: "ses_auth_r5",
        agent: "worker",
        messageID: "msg_r5",
        id: "call_r5_authorized",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", beforeAuthorized)).resolves.toBeDefined();

      const permAssetDelete = {
        sessionID: "ses_auth_r5",
        agent: "worker",
        action: "shell",
        resources: ["rm Content/Hero.uasset"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", permAssetDelete);
      expect(permAssetDelete.effect).toBe("ask");
    } finally {
      await h.cleanup();
    }
  });

  test("R6: solo_evidence extracts exact slices + SHA-256 and execute.before injects ContextSlices into cold worker", async () => {
    const h = await createHarness();
    try {
      const lines = Array.from({ length: 60 }, (_, i) => {
        if (i === 9) return "export function add(a: number, b: number) {";
        if (i === 10) return "  return a + b;";
        if (i === 11) return "}";
        return `// filler line ${i + 1}`;
      });
      writeProjectFile(h.projectDir, "src/calc.ts", lines.join("\n") + "\n");

      const evidence = await h.executeTool(
        "solo_evidence",
        {
          oracle_tier: "T1_DIFF_TEST",
          regime: "TEST_RICH",
          summary: "add() implementation",
          hypotheses: ["off-by-one in add"],
          slices: [{ path: "src/calc.ts", start_line: 10, end_line: 12, note: "target" }],
          candidate_checks: ["bun test"],
        },
        { sessionID: "ses_recon_r6", agent: "recon" },
      );
      const slice = evidence.metadata.slices[0];
      const expectedSliceText = lines.slice(9, 12).join("\n");
      expect(slice.text).toBe(expectedSliceText);
      expect(slice.sha256).toBe(sha256(expectedSliceText));
      expect(slice.path).toBe("src/calc.ts");
      expect(slice.start_line).toBe(10);
      expect(slice.end_line).toBe(12);
      expect(resultText(evidence)).toContain("EVIDENCE_PACKET");

      const beforeEvent = await h.fireHook("tool", "execute.before", {
        tool: "subagent",
        input: {
          agent: "worker",
          description: "fix add",
          prompt: "Implement the fix in `src/calc.ts` per HANDOFF.",
        },
        sessionID: "ses_parent_r6",
        agent: "solo",
        messageID: "msg_r6",
        id: "call_worker_r6",
        codemode: false,
      });
      const prompt = String(beforeEvent.input.prompt);
      expect(prompt).toContain("[PRELOADED_CONTEXT_SLICES]");
      expect(prompt).toContain("src/calc.ts:10-12");
      expect(prompt).toContain(slice.sha256);
      expect(prompt).toContain("10: export function add(a: number, b: number) {");
      expect(prompt).toContain("11:   return a + b;");
      expect(prompt).toContain("12: }");
      expect(prompt).not.toContain("// filler line 40");
      expect(prompt).toContain("Implement the fix in `src/calc.ts` per HANDOFF.");

      // solo_evidence must block .env secret files and workspace-escaping paths
      writeProjectFile(h.projectDir, ".env", "API_KEY=secret\n");
      await expect(
        h.executeTool(
          "solo_evidence",
          { slices: [{ path: ".env", start_line: 1, end_line: 1 }] },
          { sessionID: "ses_recon_r6", agent: "recon" },
        ),
      ).rejects.toThrow("SECRET_FILE");
      await expect(
        h.executeTool(
          "solo_evidence",
          { slices: [{ path: "../../etc/hostname", start_line: 1, end_line: 1 }] },
          { sessionID: "ses_recon_r6", agent: "recon" },
        ),
      ).rejects.toThrow("WORKSPACE_BOUNDARY");

      // Symlinks pointing to .env or outside workspace must also be blocked in solo_evidence
      fs.symlinkSync("/etc/hostname", path.join(h.projectDir, "ev_link_outside"));
      fs.symlinkSync(path.join(h.projectDir, ".env"), path.join(h.projectDir, "ev_link_secret"));
      await expect(
        h.executeTool(
          "solo_evidence",
          { slices: [{ path: "ev_link_secret", start_line: 1, end_line: 1 }] },
          { sessionID: "ses_recon_r6", agent: "recon" },
        ),
      ).rejects.toThrow("SECRET_FILE");
      await expect(
        h.executeTool(
          "solo_evidence",
          { slices: [{ path: "ev_link_outside", start_line: 1, end_line: 1 }] },
          { sessionID: "ses_recon_r6", agent: "recon" },
        ),
      ).rejects.toThrow("WORKSPACE_BOUNDARY");
    } finally {
      await h.cleanup();
    }
  });

  test("R7: hallucinated/unknown subagent sessionID is stripped and cold-spawned with warning", async () => {
    const h = await createHarness();
    try {
      await h.fireHook("tool", "execute.after", {
        tool: "subagent",
        input: { agent: "worker", description: "first", prompt: "do x" },
        sessionID: "ses_parent_r7",
        agent: "solo",
        messageID: "msg_r7",
        id: "call_r7_0",
        codemode: false,
        status: "completed",
        result: {
          content: "Subagent started",
          metadata: { sessionID: "ses_child_abc123" },
        },
      });

      const warmEvent = {
        tool: "subagent",
        input: {
          agent: "worker",
          description: "follow",
          prompt: "Continue.",
          sessionID: "ses_child_abc123",
        },
        sessionID: "ses_parent_r7",
        agent: "solo",
        messageID: "msg_r7",
        id: "call_r7_1",
        codemode: false,
      };
      await h.fireHook("tool", "execute.before", warmEvent);
      expect(warmEvent.input.sessionID).toBe("ses_child_abc123");
      expect(String(warmEvent.input.prompt)).not.toContain("SESSION_SANITIZED");

      for (const bad of ["ses", "ses_unknown999"]) {
        const badEvent = {
          tool: "subagent",
          input: {
            agent: "worker",
            description: "bad session",
            prompt: "Continue work",
            sessionID: bad,
          },
          sessionID: "ses_parent_r7",
          agent: "solo",
          messageID: "msg_r7",
          id: `call_r7_bad_${bad}`,
          codemode: false,
        };
        await h.fireHook("tool", "execute.before", badEvent);
        expect("sessionID" in badEvent.input).toBe(false);
        const prompt = String(badEvent.input.prompt);
        expect(prompt).toContain("[SESSION_SANITIZED]");
        expect(prompt).toContain(bad);
        expect(prompt).toContain("Continue work");
      }
    } finally {
      await h.cleanup();
    }
  });

  test("R8: mechanical read-only sandbox for recon and temp-only sandbox for auditor", async () => {
    const h = await createHarness();
    try {
      writeProjectFile(h.projectDir, "src/locked.ts", "export const locked = true;\n");

      let deepNestedSh = "echo ok";
      for (let i = 0; i < 7; i++) {
        deepNestedSh = `sh -c "${deepNestedSh.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      const reconBlocked = [
        "echo hi > out.txt",
        "echo hi | tee out.txt",
        "sed -i 's/a/b/' file.txt",
        "rm -rf tmp",
        "mv a b",
        "cp a b",
        "python -c \"open('x.txt','w').write('y')\"",
        "python3 -c'open(\"x.txt\",\"w\").write(\"y\")'",
        "python3 -c \"import os; os.system('touch pwn')\"",
        "node -e \"require('child_process').execSync('touch pwn')\"",
        "bun -e \"require('fs').writeFileSync('x.txt','y')\"",
        "bun -e \"Bun.write('x.txt','y')\"",
        "Set-Content -Path foo.txt -Value bar",
        "echo hi | Out-File foo.txt",
        "Remove-Item foo.txt",
        "[System.IO.File]::WriteAllBytes('foo.bin', [byte[]](1,2))",
        "touch new.txt",
        "mkdir newdir",
        "echo $(touch pwn.txt)",
        "echo `rm -rf tmp`",
        "cat <(touch pwn.txt)",
        "echo $(unclosed",
        "bash -c 'touch pwn.txt'",
        "bash -c -- 'touch pwn.txt'",
        "bash -c \"$(echo dG91Y2ggeA== | base64 -d)\"",
        "sh -c 'rm foo'",
        "sh -c \"sh -c 'sh -c \\\"touch pwn.txt\\\"'\"",
        deepNestedSh,
        "powershell -Command 'Set-Content foo bar'",
        "powershell -com 'Set-Content foo bar'",
        "powershell -comm 'Remove-Item foo'",
        `powershell -ec ${Buffer.from("Set-Content foo bar", "utf16le").toString("base64")}`,
        `powershell -en ${Buffer.from("Remove-Item foo", "utf16le").toString("base64")}`,
        "powershell -EncodedCommand NOT_VALID_BASE64!!!",
        "cmd /c del foo.txt",
        "npx --yes rimraf src",
        "bunx rimraf src",
        "bun x rimraf src",
        "pnpm dlx rimraf src",
        "yarn dlx rimraf src",
        "npm exec rimraf src",
        "uvx ruff format",
        "pipx run black .",
        "python3 -m pip install evil",
        "python3 -m http.server 8000",
        "python3 -m venv .venv",
        "env FOO=1 rm foo.txt",
        "timeout 5 touch pwn.txt",
        "find . -delete",
        "find . -exec rm {} +",
        "find . -fprint out.txt",
        "ls | xargs rm",
        "tar -xf archive.tar",
        "tar -cf out.tar src/",
        "unzip archive.zip",
        "gunzip file.gz",
        "rsync -a src/ dst/",
        "curl --output=pwn.txt https://example.com",
        "curl -opwn.txt https://example.com",
        "curl -sLO https://example.com/a",
        "wget https://example.com/a",
        "git -C . commit -m x",
        "git -c user.name=a push origin main",
        "svn --username bob commit -m x",
      ];
      for (const command of reconBlocked) {
        const ev = {
          tool: "shell",
          input: { command },
          sessionID: "ses_r8",
          agent: "recon",
          messageID: "msg_r8",
          id: "call_r8_recon",
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", ev)).rejects.toThrow("READ_ONLY_SANDBOX");
      }

      const reconAllowed = [
        "grep -n foo src/foo.ts",
        "ls -la",
        "git status",
        "git -C . status",
        "git -c color.ui=false log -n 5",
        "find . -name '*.ts'",
        "tar -tf archive.tar",
        "curl -s https://example.com",
        "wget -O - https://example.com",
        "python -c \"print('ok')\"",
        "python3 -m json.tool package.json",
      ];
      for (const command of reconAllowed) {
        const ev = {
          tool: "shell",
          input: { command },
          sessionID: "ses_r8",
          agent: "recon",
          messageID: "msg_r8",
          id: "call_r8_recon_ok",
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", ev)).resolves.toBeDefined();
      }

      const reconPerm = {
        sessionID: "ses_r8",
        agent: "recon",
        action: "shell",
        resources: ["rm -rf src"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", reconPerm);
      expect(reconPerm.effect).toBe("deny");

      const reconEditPerm = {
        sessionID: "ses_r8",
        agent: "recon",
        action: "edit",
        resources: ["src/locked.ts"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", reconEditPerm);
      expect(reconEditPerm.effect).toBe("deny");

      const auditorBlocked = [
        "rm src/locked.ts",
        "touch src/new.ts",
        "echo hi > src/out.txt",
        "sed -i 's/a/b/' src/locked.ts",
        "cp /tmp/opencode/probe.py src/locked.ts",
        "python -c \"open('src/locked.ts','w').write('x')\"",
        "python3 -c 'open(\"/tmp/opencode/ok.txt\",\"w\")' > src/pwn.txt",
        "python3 -c 'p=\"src/pwn.txt\"; open(p,\"w\").write(\"x\")'",
        "python3 -c \"import os; os.system('touch src/pwn.txt')\"",
        "bash -c 'touch src/pwn.txt'",
        "bash -c \"$(echo dG91Y2ggc3JjL3B3bi50eHQ= | base64 -d)\"",
        "powershell -EncodedCommand NOT_VALID_BASE64!!!",
        "ln -s src/locked.ts /tmp/opencode/escape-link.ts",
        "New-Item -ItemType SymbolicLink -Path /tmp/opencode/escape-link.ts -Target src/locked.ts",
        "npx --yes rimraf src",
        "bun x rimraf src",
        "python3 -m pip install evil",
        "python3 -m http.server 8000",
        "echo $(touch src/pwn.txt)",
        "find . -delete",
        "find /tmp/opencode -exec rm src/locked.ts \\;",
        "curl --output=src/pwn.txt https://example.com",
        "wget https://example.com/a",
        "git commit -m msg",
        "git -C . commit -m msg",
      ];
      for (const command of auditorBlocked) {
        const ev = {
          tool: "shell",
          input: { command },
          sessionID: "ses_r8",
          agent: "auditor",
          messageID: "msg_r8",
          id: "call_r8_auditor",
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", ev)).rejects.toThrow(
          "AUDITOR_TEMP_SANDBOX",
        );
      }

      const auditorAllowed = [
        "echo hi > /tmp/opencode/solo-r8-probe.txt",
        "touch /tmp/opencode/solo-r8-probe.py",
        "rm /tmp/opencode/solo-r8-probe.py",
        "python /tmp/opencode/solo-r8-probe.py",
        "python3 -c 'open(\"/tmp/opencode/solo-r8-probe.txt\",\"w\").write(\"ok\")'",
        "sed -i 's/a/b/' /tmp/opencode/solo-r8-probe.txt",
        "mkdir -p /tmp/opencode/solo-r8 && touch /tmp/opencode/solo-r8/a.txt",
        "bash -c 'touch /tmp/opencode/solo-r8-probe.txt'",
        "find /tmp/opencode/solo-r8 -delete",
        "curl -o /tmp/opencode/solo-r8.json https://example.com",
        "python3 -m pytest tests/",
      ];
      for (const command of auditorAllowed) {
        const ev = {
          tool: "shell",
          input: { command },
          sessionID: "ses_r8",
          agent: "auditor",
          messageID: "msg_r8",
          id: "call_r8_auditor_ok",
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", ev)).resolves.toBeDefined();
      }

      // Auditor write/edit/apply_patch with filePath, file_path, target, Move to, and fail-closed empty input
      for (const badToolCall of [
        { tool: "write", input: { path: "src/locked.ts", content: "x" } },
        { tool: "write", input: { filePath: "src/locked.ts", content: "x" } },
        { tool: "edit", input: { file_path: "src/locked.ts", oldString: "a", newString: "b" } },
        { tool: "edit", input: { target: "src/locked.ts" } },
        { tool: "edit", input: {} },
        {
          tool: "apply_patch",
          input: { patchText: "*** Begin Patch\n*** Update File: /tmp/opencode/a.ts\n*** Move to: src/locked.ts\n*** End Patch" },
        },
      ]) {
        const ev = {
          ...badToolCall,
          sessionID: "ses_r8",
          agent: "auditor",
          messageID: "msg_r8",
          id: "call_r8_write_blocked",
          codemode: false,
        };
        await expect(h.fireHook("tool", "execute.before", ev)).rejects.toThrow(
          "AUDITOR_TEMP_SANDBOX",
        );
      }

      const auditWriteAllowed = {
        tool: "write",
        input: { path: "/tmp/opencode/solo-r8-probe.ts", content: "x" },
        sessionID: "ses_r8",
        agent: "auditor",
        messageID: "msg_r8",
        id: "call_r8_write_ok",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", auditWriteAllowed)).resolves.toBeDefined();

      const auditPatchBlocked = {
        tool: "patch",
        input: { patchText: "*** Begin Patch\n*** Update File: src/locked.ts\n*** End Patch" },
        sessionID: "ses_r8",
        agent: "auditor",
        messageID: "msg_r8",
        id: "call_r8_patch_blocked",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", auditPatchBlocked)).rejects.toThrow(
        "AUDITOR_TEMP_SANDBOX",
      );

      const auditorPermEditProject = {
        sessionID: "ses_r8",
        agent: "auditor",
        action: "edit",
        resources: ["src/locked.ts"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", auditorPermEditProject);
      expect(auditorPermEditProject.effect).toBe("deny");

      const auditorPermEditTemp = {
        sessionID: "ses_r8",
        agent: "auditor",
        action: "edit",
        resources: ["/tmp/opencode/solo-r8-probe.ts"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", auditorPermEditTemp);
      expect(auditorPermEditTemp.effect).toBe("allow");

      const auditorPermShellProject = {
        sessionID: "ses_r8",
        agent: "auditor",
        action: "shell",
        resources: ["rm src/locked.ts"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", auditorPermShellProject);
      expect(auditorPermShellProject.effect).toBe("deny");

      const auditorPermShellTemp = {
        sessionID: "ses_r8",
        agent: "auditor",
        action: "shell",
        resources: ["rm /tmp/opencode/solo-r8-probe.py"],
        effect: "allow",
      };
      await h.fireHook("permission", "evaluate", auditorPermShellTemp);
      expect(auditorPermShellTemp.effect).toBe("allow");

      // Pre-existing symlink in /tmp/opencode pointing to a project file must be blocked for auditor shell, write, and permission hooks
      fs.mkdirSync(h.tempDir, { recursive: true });
      const escapeLink = path.join(h.tempDir, `solo-r8-escape-${process.pid}-${Date.now()}.ts`);
      fs.symlinkSync(path.join(h.projectDir, "src/locked.ts"), escapeLink);
      try {
        await expect(
          h.fireHook("tool", "execute.before", {
            tool: "shell",
            input: { command: `echo PWN > ${escapeLink}` },
            sessionID: "ses_r8",
            agent: "auditor",
            messageID: "msg_r8",
            id: "call_r8_symlink_shell",
            codemode: false,
          }),
        ).rejects.toThrow("AUDITOR_TEMP_SANDBOX");

        await expect(
          h.fireHook("tool", "execute.before", {
            tool: "write",
            input: { filePath: escapeLink, content: "PWN" },
            sessionID: "ses_r8",
            agent: "auditor",
            messageID: "msg_r8",
            id: "call_r8_symlink_write",
            codemode: false,
          }),
        ).rejects.toThrow("AUDITOR_TEMP_SANDBOX");

        const permSymlink = {
          sessionID: "ses_r8",
          agent: "auditor",
          action: "edit",
          resources: [escapeLink],
          effect: "allow",
        };
        await h.fireHook("permission", "evaluate", permSymlink);
        expect(permSymlink.effect).toBe("deny");
      } finally {
        fs.rmSync(escapeLink, { force: true });
      }
    } finally {
      await h.cleanup();
    }
  });

  test("R9: daemon FD-leak guard and STALLED_GRADIENT circuit breaker", async () => {
    const h = await createHarness();
    try {
      expect(detectDaemonFdLeakRisk("sleep 5 &").risky).toBe(true);
      expect(detectDaemonFdLeakRisk("llmctl use qwen4").risky).toBe(true);
      expect(detectDaemonFdLeakRisk("nohup node server.js >/tmp/server.log 2>&1 </dev/null &").risky).toBe(
        false,
      );

      const blockedA = await h.executeTool("solo_check", { command: "sleep 5 &" });
      expect(blockedA.metadata.blocked).toBe(true);
      expect(blockedA.metadata.reason).toBe("FD_LEAK_GUARD");
      expect(resultText(blockedA)).toContain("FD_LEAK_GUARD");

      const blockedB = await h.executeTool("solo_check", { command: "llmctl use qwen4" });
      expect(blockedB.metadata.blocked).toBe(true);
      expect(blockedB.metadata.reason).toBe("FD_LEAK_GUARD");

      const shellDaemon = {
        tool: "shell",
        input: { command: "nohup node server.js &" },
        sessionID: "ses_r9",
        agent: "worker",
        messageID: "msg_r9",
        id: "call_r9_daemon",
        codemode: false,
      };
      await expect(h.fireHook("tool", "execute.before", shellDaemon)).rejects.toThrow("FD_LEAK_GUARD");

      const shellHookEvent = {
        command: "llmctl use qwen4",
        cwd: h.projectDir,
        timeout: 1000,
        shell: "/bin/sh",
        env: {},
      };
      await expect(h.fireHook("shell", "create.before", shellHookEvent)).rejects.toThrow("FD_LEAK_GUARD");

      const failCommand = "node -e \"console.error('AssertionError: boom'); process.exit(1)\"";
      const f1 = await h.executeTool("solo_check", { command: failCommand }, { sessionID: "ses_cb_r9" });
      expect(f1.metadata.exitCode).not.toBe(0);
      expect(f1.metadata.stalledGradient).toBe(false);
      expect(resultText(f1)).not.toContain("[CIRCUIT_BREAKER: STALLED_GRADIENT]");

      const f2 = await h.executeTool("solo_check", { command: failCommand }, { sessionID: "ses_cb_r9" });
      expect(f2.metadata.exitCode).not.toBe(0);
      expect(f2.metadata.stalledGradient).toBe(true);
      expect(f2.metadata.shouldEscalateWorker).toBe(true);
      expect(resultText(f2)).toContain("[CIRCUIT_BREAKER: STALLED_GRADIENT]");

      // Process-group timeout kills child/grandchild trees promptly without hanging for full sleep duration
      for (const sleepCmd of ["sleep 10", "sh -c 'sleep 10'"]) {
        const tStart = Date.now();
        const timedOutRes = await h.executeTool(
          "solo_check",
          { command: sleepCmd, timeout_ms: 250 },
          { sessionID: "ses_timeout_r9" },
        );
        const tElapsed = Date.now() - tStart;
        expect(timedOutRes.metadata.timedOut).toBe(true);
        expect(timedOutRes.metadata.exitCode).toBe(124);
        expect(tElapsed).toBeLessThan(1500);
      }
    } finally {
      await h.cleanup();
    }
  });

  test("R10: local-first semaphore spillover router, failover, context spill, and worker escalation", async () => {
    const healthyServer = Bun.serve({
      port: 0,
      fetch: () => new Response("ok"),
    });
    const slowServer = Bun.serve({
      port: 0,
      async fetch() {
        await Bun.sleep(250);
        return new Response("late");
      },
    });
    const healthyUrl = `http://127.0.0.1:${healthyServer.port}/health`;
    const slowUrl = `http://127.0.0.1:${slowServer.port}/health`;
    const spilloverOptions = (healthUrl: string, healthTimeoutMs = 100) => ({
      enabled: true,
      healthUrl,
      healthTimeoutMs,
      healthTtlMs: 50,
      maxInflight: 1,
      maxContextMessages: 2,
      agents: ["recon", "worker"],
      localModel: { providerID: "qwen4", modelID: "qwen4-35b-a3b-uncensored", variant: "high" },
      fallbackModel: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash", variant: "max" },
      escalationModel: { providerID: "kimi-code-plan-cn", modelID: "k3.1-pro", variant: "max" },
    });

    const baseModel = () => ({ providerID: "base-provider", id: "base-model", variant: "medium" });
    const resolveEvent = async (h: Awaited<ReturnType<typeof createHarness>>, event: any) => {
      await h.fireHook("session", "experimental.model.resolve", event);
      return event.model;
    };

    const h1 = await createHarness({
      pluginOptions: { localSpillover: spilloverOptions(healthyUrl) },
    });
    const h2 = await createHarness({
      pluginOptions: { localSpillover: spilloverOptions(slowUrl, 40) },
    });
    const h3 = await createHarness({
      pluginOptions: { localSpillover: spilloverOptions(healthyUrl) },
    });
    try {
      const first = await resolveEvent(h1, {
        sessionID: "ses_child_1",
        agent: "recon",
        kind: "primary",
        model: baseModel(),
      });
      expect(first.providerID).toBe("qwen4");
      expect(first.id).toBe("qwen4-35b-a3b-uncensored");
      expect(first.variant).toBe("high");

      const start = Date.now();
      const second = await resolveEvent(h1, {
        sessionID: "ses_child_2",
        agent: "worker",
        kind: "primary",
        model: baseModel(),
      });
      expect(second.providerID).toBe("opencode-go");
      expect(second.id).toBe("deepseek-v4.1-flash");
      expect(second.variant).toBe("max");
      expect(Date.now() - start).toBeLessThan(500);

      await h1.fireHook("session", "experimental.idle", {
        sessionID: "ses_child_1",
        background: [],
      });

      const third = await resolveEvent(h1, {
        sessionID: "ses_child_3",
        agent: "recon",
        kind: "primary",
        model: baseModel(),
      });
      expect(third.providerID).toBe("qwen4");

      await h1.fireHook("session", "context", {
        sessionID: "ses_ctx_depth",
        messages: [{}, {}, {}],
        system: [],
        tools: {},
        options: {},
        model: baseModel(),
        agent: "recon",
      });
      const spilledContext = await resolveEvent(h1, {
        sessionID: "ses_ctx_depth",
        agent: "recon",
        kind: "primary",
        model: baseModel(),
      });
      expect(spilledContext.providerID).toBe("opencode-go");
      expect(spilledContext.id).toBe("deepseek-v4.1-flash");

      const failover = await resolveEvent(h2, {
        sessionID: "ses_child_slow",
        agent: "recon",
        kind: "primary",
        model: baseModel(),
      });
      expect(failover.providerID).toBe("opencode-go");
      expect(failover.id).toBe("deepseek-v4.1-flash");

      const failCommand = "node -e \"console.error('AssertionError: escalated boom'); process.exit(1)\"";
      await h3.executeTool("solo_check", { command: failCommand }, { sessionID: "ses_parent_r10" });
      await h3.executeTool("solo_check", { command: failCommand }, { sessionID: "ses_parent_r10" });
      const escalated = await resolveEvent(h3, {
        sessionID: "ses_child_worker_r10",
        agent: "worker",
        kind: "primary",
        model: baseModel(),
      });
      expect(escalated.providerID).toBe("kimi-code-plan-cn");
      expect(escalated.id).toBe("k3.1-pro");
      expect(escalated.variant).toBe("max");
    } finally {
      await h1.cleanup();
      await h2.cleanup();
      await h3.cleanup();
      (healthyServer as any).stop(true);
      (slowServer as any).stop(true);
    }
  });
});
