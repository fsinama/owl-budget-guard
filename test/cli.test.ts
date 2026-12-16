import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { run } from "../src/cli.ts";
import { fixtures, payment, root } from "./helpers.ts";

async function cli(argv: string[]) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: fixtures,
  });
  return { code, stdout, stderr };
}

describe("cli", () => {
  it("validates the policy file", async () => {
    const r = await cli(["policy"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "Policy is valid: 5 rules\n");
  });

  it("dry-runs an operations file and exits 1 on rejections", async () => {
    const r = await cli(["check", "operations.json", "--balances", "balances.json"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^ALLOW {2}op-1\nREJECT op-2\n {7}amount_over_limit \[payment-cap\]/);
    assert.match(r.stdout, /non_integer_amount: amount 19.99 is not an integer/);
    assert.match(r.stdout, /2 allowed, 2 rejected/);
  });

  it("prints JSON and reads starting balances", async () => {
    const r = await cli(["check", "operations.json", "--json", "--balances", "balances.json"]);
    const result = JSON.parse(r.stdout);
    assert.equal(result.allowed, 2);
    assert.deepEqual(result.balances, { main: 115000, savings: 15000 });
  });

  it("returns usage errors", async () => {
    assert.equal((await cli([])).code, 2);
    assert.equal((await cli(["check"])).code, 2);
    assert.equal((await cli(["launch"])).code, 2);
    assert.equal((await cli(["policy", "--policy", "missing.json"])).code, 1);
  });
});

describe("mcp server", () => {
  it("serves the tools to the official MCP client over stdio", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        join(root, "src", "bin.ts"),
        "serve",
        "--policy",
        join(fixtures, "budget-policy.json"),
      ],
      stderr: "pipe",
    });
    const client = new Client({ name: "owl-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name),
        ["validate_operation", "simulate_operations", "get_policy"],
      );
      const rejected = await client.callTool({
        name: "validate_operation",
        arguments: { operation: payment("p1", 60000), balances: { main: 100000 } },
      });
      const decision = rejected.structuredContent as { allowed: boolean; violations: unknown[] };
      assert.equal(decision.allowed, false);
      assert.equal(decision.violations.length, 1);

      const simulated = await client.callTool({
        name: "simulate_operations",
        arguments: {
          operations: [payment("a", 30000), payment("b", 30000)],
          balances: { main: 40000 },
        },
      });
      const sim = simulated.structuredContent as { allowed: number; balances: { main: number } };
      assert.equal(sim.allowed, 1);
      assert.equal(sim.balances.main, 10000);

      const invalid = await client.callTool({
        name: "simulate_operations",
        arguments: { operations: [], balances: { main: 1.5 } },
      });
      assert.equal(invalid.isError, true);

      const policy = await client.callTool({ name: "get_policy", arguments: {} });
      assert.equal((policy.structuredContent as { currency: string }).currency, "EUR");
    } finally {
      await client.close();
    }
  });
});
