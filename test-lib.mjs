import { test, describe, before, after } from "node:test";
import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import {
  parseEvents,
  splitTokens,
  sessionUsage,
  changedSince,
  gitSnapshot,
  resolveConfig,
  defaultConfig,
} from "./lib.mjs";

describe("lib.mjs", () => {
  let tmp;

  before(() => {
    tmp = mkdtempSync(join(tmpdir(), "forge-delegate-test-"));
  });

  after(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("parseEvents", () => {
    test("final = text after last tool_use", () => {
      const stdout = [
        '{"type":"text","part":{"text":"First message"}}',
        '{"type":"tool_use","part":{"tool":"read","state":{"input":{"filePath":"a.txt"}}}}',
        '{"type":"text","part":{"text":"After tool 1"}}',
        '{"type":"tool_use","part":{"tool":"write","state":{"input":{"filePath":"b.txt"}}}}',
        '{"type":"text","part":{"text":"Final answer"}}',
      ].join("\n");
      const r = parseEvents(stdout);
      assert.strictEqual(r.final, "Final answer");
      assert.strictEqual(r.text, "First message\nAfter tool 1\nFinal answer");
    });

    test("final = whole text when no tool_use", () => {
      const stdout = [
        '{"type":"text","part":{"text":"Hello"}}',
        '{"type":"text","part":{"text":"World"}}',
      ].join("\n");
      const r = parseEvents(stdout);
      assert.strictEqual(r.final, "Hello\nWorld");
      assert.strictEqual(r.text, "Hello\nWorld");
    });

    test("splitTokens with missing fields", () => {
      assert.deepStrictEqual(splitTokens({}), { fresh: 0, cached: 0 });
      assert.deepStrictEqual(splitTokens({ input: 10, output: 5, reasoning: 2 }), { fresh: 17, cached: 0 });
      assert.deepStrictEqual(splitTokens({ cache: { read: 100, write: 50 } }), { fresh: 0, cached: 150 });
      assert.deepStrictEqual(splitTokens({ input: 10, output: 5, cache: { read: 100 } }), { fresh: 15, cached: 100 });
    });

    test("parseEvents accumulates fresh/cached from step_finish", () => {
      const stdout = [
        '{"type":"step_finish","part":{"tokens":{"input":10,"output":5,"cache":{"read":20}}}}',
        '{"type":"step_finish","part":{"tokens":{"input":8,"output":3,"reasoning":2,"cache":{"write":10}}}}',
      ].join("\n");
      const r = parseEvents(stdout);
      assert.strictEqual(r.fresh, 10 + 5 + 8 + 3 + 2); // 28
      assert.strictEqual(r.cached, 20 + 10); // 30
      assert.strictEqual(r.tokens, 58);
    });
  });

  describe("changedSince", () => {
    test("returns only new lines, sorted, '.' key for root", () => {
      const before = new Map([[".", new Set([" M a.txt"])]]);
      const after = new Map([[".", new Set([" M a.txt", "?? b.txt"])]]);
      const r = changedSince(before, after);
      assert.deepStrictEqual(r, [".: ?? b.txt"]);
    });

    test("handles multiple repos", () => {
      const before = new Map([["sub", new Set([" M x.txt"])]]);
      const after = new Map([["sub", new Set([" M x.txt", "?? y.txt"])]]);
      const r = changedSince(before, after);
      assert.deepStrictEqual(r, ["sub: ?? y.txt"]);
    });
  });

  describe("gitSnapshot", () => {
    test("finds root repo and nested repo, normalizes paths to /", () => {
      const root = join(tmp, "root");
      const nested = join(root, "a", "b");
      mkdirSync(root, { recursive: true });
      mkdirSync(nested, { recursive: true });

      // init root repo
      execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@test"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: root, stdio: "ignore" });
      writeFileSync(join(root, "root.txt"), "root");
      execFileSync("git", ["add", "root.txt"], { cwd: root, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: root, stdio: "ignore" });
      // untracked in root
      writeFileSync(join(root, "new-root.txt"), "new");

      // init nested repo
      execFileSync("git", ["init"], { cwd: nested, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@test"], { cwd: nested, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: nested, stdio: "ignore" });
      writeFileSync(join(nested, "nested.txt"), "nested");
      execFileSync("git", ["add", "nested.txt"], { cwd: nested, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: nested, stdio: "ignore" });
      // untracked in nested
      writeFileSync(join(nested, "new-nested.txt"), "new");

      const snap = gitSnapshot(root);
      assert.ok(snap.has("."), "root repo found");
      assert.ok(snap.has("a/b"), "nested repo found with normalized path");
      // Check untracked files appear
      const rootLines = snap.get(".");
      const nestedLines = snap.get("a/b");
      assert.ok(Array.from(rootLines).some(l => l.includes("new-root.txt")), "root untracked");
      assert.ok(Array.from(nestedLines).some(l => l.includes("new-nested.txt")), "nested untracked");
    });

    test("returns empty Map when no repos", () => {
      const empty = join(tmp, "empty");
      mkdirSync(empty, { recursive: true });
      const snap = gitSnapshot(empty);
      assert.strictEqual(snap.size, 0);
    });
  });

  describe("resolveConfig", () => {
    test("reportStyle: override beats config (profile-free call)", () => {
      // Use defaultConfig to test default reportStyle
      const cfg = defaultConfig();
      assert.ok(cfg.reportStyle && cfg.reportStyle.length > 0);

      // resolveConfig with override
      const r = resolveConfig({ reportStyle: "custom style" });
      assert.strictEqual(r.reportStyle, "custom style");

      // resolveConfig without override uses defaultConfig
      const r2 = resolveConfig({});
      assert.strictEqual(r2.reportStyle, cfg.reportStyle);
    });
  });
});