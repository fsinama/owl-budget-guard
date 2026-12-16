<p align="center"><img src="docs/banner.svg" alt="owl-budget-guard" width="100%"></p>

# owl-budget-guard

[![CI](https://github.com/fsinama/owl-budget-guard/actions/workflows/ci.yml/badge.svg)](https://github.com/fsinama/owl-budget-guard/actions/workflows/ci.yml)

Lightweight MCP server and CLI that validate payments, refunds, transfers and paid API calls against a written policy, and dry-run a sequence of them before anything is executed.

## Problem

An agent that can move money or call a paid API needs a check that does not depend on its own judgment. owl-budget-guard gives the same answer for the same input: amounts are integer minor units, time windows come from the timestamp of each operation, and a rejected operation carries a stable code. It never executes anything.

## Quick start

```bash
npm install -g github:fsinama/owl-budget-guard
owl-budget-guard policy --policy budget-policy.json
owl-budget-guard check operations.json --policy budget-policy.json --balances balances.json
owl-budget-guard serve --policy budget-policy.json   # MCP server on stdio
```

MCP client configuration:

```json
{
  "mcpServers": {
    "budget-guard": {
      "command": "owl-budget-guard",
      "args": ["serve", "--policy", "/path/to/budget-policy.json"]
    }
  }
}
```

## Example

`budget-policy.json`:

```json
{
  "currency": "EUR",
  "accounts": { "main": { "minBalance": 0 }, "savings": { "minBalance": 10000 } },
  "rules": [
    { "id": "payment-cap", "match": { "kind": "payment" }, "maxAmount": 50000, "requireIdempotencyKey": true },
    { "id": "daily-spend", "match": { "kind": "payment" }, "window": { "period": "day", "maxAmount": 80000, "maxCount": 3 } },
    { "id": "llm-month", "match": { "kind": "api_call", "provider": "openrouter" }, "maxUnits": 20000, "window": { "period": "month", "maxUnits": 50000, "maxAmount": 500 } },
    { "id": "no-gambling", "match": { "category": "gambling" }, "deny": true }
  ]
}
```

`operations.json`:

```json
[
  { "id": "op-1", "kind": "payment", "amount": 30000, "currency": "EUR", "at": "2026-03-14T09:00:00Z", "account": "main", "idempotencyKey": "k1" },
  { "id": "op-2", "kind": "payment", "amount": 60000, "currency": "EUR", "at": "2026-03-14T10:00:00Z", "account": "main", "idempotencyKey": "k2" },
  { "id": "op-3", "kind": "payment", "amount": 19.99, "currency": "EUR", "at": "2026-03-14T11:00:00Z", "account": "main", "idempotencyKey": "k3" },
  { "id": "op-4", "kind": "transfer", "amount": 45000, "currency": "EUR", "at": "2026-03-14T12:00:00Z", "account": "savings", "toAccount": "main" }
]
```

Output with balances `{ "main": 100000, "savings": 60000 }`:

```text
ALLOW  op-1
REJECT op-2
       amount_over_limit [payment-cap]: amount 60000 exceeds the limit 50000
       window_amount_exceeded [daily-spend]: day 2026-03-14: 30000 used + 60000 exceeds 80000
REJECT op-3
       non_integer_amount: amount 19.99 is not an integer; use minor units (cents)
ALLOW  op-4

2 allowed, 2 rejected
Balances after dry run (minor units):
  main: 115000
  savings: 15000
```

The exit code is `0` when every operation is allowed, `1` when at least one is rejected or the policy is invalid, and `2` for usage errors.

## Architecture and configuration

```text
src/
  policy.ts   policy and operation types, policy validation
  guard.ts    evaluate (one operation), apply, simulate (ordered dry run), text report
  mcp.ts      dependency-free MCP server over stdio (JSON-RPC 2.0, tools)
  server.ts   the three MCP tools
  cli.ts      argument parsing and exit codes
```

There is no runtime dependency. The tests drive the server with the official `@modelcontextprotocol/sdk` client.

### Operations

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | Your identifier, echoed in the decision |
| `kind` | yes | `payment`, `refund`, `transfer` or `api_call` |
| `amount` | yes | Non-negative integer in minor units; a float is rejected, never rounded |
| `currency` | yes | ISO 4217 code |
| `at` | yes | ISO 8601 instant; windows are computed in UTC from it |
| `account` | no | Debited account (credited for a refund) |
| `toAccount` | transfers | Credited account |
| `category`, `provider` | no | Matched by rules |
| `units` | no | Tokens or requests of an API call |
| `idempotencyKey` | no | A key seen earlier in the same run is rejected |

### Rules

A rule applies when every field of `match` equals the operation (`kind`, `category`, `provider`, `account`); a rule without `match` applies to everything. All matching rules are checked.

| Rule field | Violation code |
| --- | --- |
| `maxAmount` | `amount_over_limit` |
| `maxUnits` | `units_over_limit` |
| `window.maxAmount`, `window.maxCount`, `window.maxUnits` (`period`: `day` or `month`) | `window_amount_exceeded`, `window_count_exceeded`, `window_units_exceeded` |
| `requireIdempotencyKey` | `missing_idempotency_key` |
| `deny` | `denied` |
| `allowCurrencies` | extends the policy currency; otherwise `currency_not_allowed` |

Independent of rules: `insufficient_balance` when a debit would take an account below its `minBalance` (default 0), `duplicate_operation` for a replayed idempotency key, and the structural codes `invalid_operation`, `invalid_kind`, `invalid_amount`, `non_integer_amount`, `invalid_currency`, `invalid_timestamp`, `invalid_units`, `invalid_transfer`.

### MCP tools

| Tool | Purpose |
| --- | --- |
| `validate_operation` | Decide one operation from optional current balances |
| `simulate_operations` | Dry-run an ordered list; allowed operations update simulated balances and window usage |
| `get_policy` | Return the active policy |

### Library

```ts
import { emptyState, parsePolicy, simulate } from "owl-budget-guard";

const policy = parsePolicy(JSON.parse(policyText));
const result = simulate(policy, operations, emptyState({ main: 100000 }));
console.log(result.rejected, result.balances);
```

### Development

```bash
npm install
npm run lint
npm test
```

## License

MIT, see [LICENSE](LICENSE).
