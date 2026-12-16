import { emptyState, evaluate, formatSimulation, simulate, VERSION } from "./guard.ts";
import { McpServer, textResult } from "./mcp.ts";
import type { Policy } from "./policy.ts";

function balancesOf(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== "object" || value === null) return out;
  for (const [account, amount] of Object.entries(value)) {
    if (!Number.isSafeInteger(amount))
      throw new Error(`balance of '${account}' must be an integer in minor units`);
    out[account] = amount as number;
  }
  return out;
}

const OPERATION_SCHEMA = {
  type: "object",
  description:
    "Operation with id, kind (payment, refund, transfer, api_call), integer amount in minor units, currency, ISO 8601 at, and optional account, toAccount, category, provider, units, idempotencyKey",
};

/** MCP server exposing the policy and dry-run tools. It never executes an operation. */
export function createGuardServer(policy: Policy): McpServer {
  return new McpServer(
    { name: "owl-budget-guard", version: VERSION },
    [
      {
        name: "validate_operation",
        title: "Validate operation",
        description:
          "Check one financial or API operation against the policy. Returns allowed or rejected with a stable code per violation. Nothing is executed or recorded.",
        inputSchema: {
          type: "object",
          properties: {
            operation: OPERATION_SCHEMA,
            balances: { type: "object", description: "Current balances by account, minor units" },
          },
          required: ["operation"],
        },
        handler(args) {
          const decision = evaluate(policy, args.operation, emptyState(balancesOf(args.balances)));
          const text = formatSimulation({
            decisions: [decision],
            allowed: decision.allowed ? 1 : 0,
            rejected: decision.allowed ? 0 : 1,
            balances: {},
            usage: {},
          });
          return { ...textResult(text, { ...decision }), isError: false };
        },
      },
      {
        name: "simulate_operations",
        title: "Simulate operations",
        description:
          "Dry-run an ordered list of operations from starting balances. Allowed operations update the simulated balances and window usage; rejected ones are skipped. Nothing is executed.",
        inputSchema: {
          type: "object",
          properties: {
            operations: { type: "array", items: OPERATION_SCHEMA },
            balances: { type: "object", description: "Starting balances by account, minor units" },
          },
          required: ["operations"],
        },
        handler(args) {
          const result = simulate(
            policy,
            args.operations as unknown[],
            emptyState(balancesOf(args.balances)),
          );
          return textResult(formatSimulation(result), { ...result });
        },
      },
      {
        name: "get_policy",
        title: "Get policy",
        description: "Return the active policy: currency, account floors and rules.",
        inputSchema: { type: "object", properties: {} },
        handler() {
          return textResult(JSON.stringify(policy, null, 2), { ...policy });
        },
      },
    ],
    "Call validate_operation or simulate_operations before executing any payment, refund, transfer or paid API call. Amounts are integer minor units.",
  );
}
