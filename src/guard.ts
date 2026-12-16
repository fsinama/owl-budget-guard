import {
  OPERATION_KINDS,
  type Operation,
  type OperationKind,
  type Policy,
  type Rule,
} from "./policy.ts";

export const VERSION = "0.1.0";

export interface Violation {
  /** Stable machine-readable code. */
  code: string;
  /** Rule that produced the violation, when one did. */
  rule?: string;
  message: string;
}

export interface Decision {
  operationId: string;
  allowed: boolean;
  violations: Violation[];
  /** Balance changes the operation applies when allowed, by account. */
  effects: Record<string, number>;
}

export interface WindowUsage {
  amount: number;
  count: number;
  units: number;
}

export interface GuardState {
  balances: Record<string, number>;
  /** Usage by `${ruleId}|${windowKey}`. */
  usage: Record<string, WindowUsage>;
  idempotencyKeys: string[];
}

export interface Simulation {
  decisions: Decision[];
  allowed: number;
  rejected: number;
  balances: Record<string, number>;
  usage: Record<string, WindowUsage>;
}

export function emptyState(balances: Record<string, number> = {}): GuardState {
  return { balances: { ...balances }, usage: {}, idempotencyKeys: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural checks on an operation; a float amount is always a violation. */
export function validateOperation(input: unknown): Violation[] {
  if (!isRecord(input))
    return [{ code: "invalid_operation", message: "operation must be an object" }];
  const out: Violation[] = [];
  const bad = (code: string, message: string) => out.push({ code, message });
  if (typeof input.id !== "string" || !input.id) bad("invalid_operation", "id must be a string");
  if (!OPERATION_KINDS.includes(input.kind as OperationKind))
    bad("invalid_kind", `kind must be one of ${OPERATION_KINDS.join(", ")}`);
  if (typeof input.amount !== "number" || !Number.isFinite(input.amount))
    bad("invalid_amount", "amount must be a number of minor units");
  else if (!Number.isInteger(input.amount))
    bad("non_integer_amount", `amount ${input.amount} is not an integer; use minor units (cents)`);
  else if (!Number.isSafeInteger(input.amount) || input.amount < 0)
    bad("invalid_amount", "amount must be a non-negative safe integer");
  if (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency))
    bad("invalid_currency", "currency must be a 3-letter ISO 4217 code");
  if (typeof input.at !== "string" || Number.isNaN(Date.parse(input.at)))
    bad("invalid_timestamp", "at must be an ISO 8601 instant");
  if (
    input.units !== undefined &&
    !(Number.isSafeInteger(input.units) && (input.units as number) >= 0)
  )
    bad("invalid_units", "units must be a non-negative integer");
  if (input.kind === "transfer") {
    if (typeof input.account !== "string" || typeof input.toAccount !== "string")
      bad("invalid_transfer", "a transfer needs account and toAccount");
    else if (input.account === input.toAccount)
      bad("invalid_transfer", "a transfer needs two different accounts");
  }
  for (const key of ["account", "toAccount", "category", "provider", "idempotencyKey"]) {
    if (input[key] !== undefined && typeof input[key] !== "string")
      bad("invalid_operation", `${key} must be a string`);
  }
  return out;
}

function matches(rule: Rule, op: Operation): boolean {
  const m = rule.match;
  if (!m) return true;
  return (
    (m.kind === undefined || m.kind === op.kind) &&
    (m.category === undefined || m.category === op.category) &&
    (m.provider === undefined || m.provider === op.provider) &&
    (m.account === undefined || m.account === op.account)
  );
}

/** UTC window key: `2026-03-14` for a day, `2026-03` for a month. */
export function windowKey(at: string, period: "day" | "month"): string {
  const iso = new Date(at).toISOString();
  return period === "day" ? iso.slice(0, 10) : iso.slice(0, 7);
}

function effectsOf(op: Operation): Record<string, number> {
  const effects: Record<string, number> = {};
  const add = (account: string | undefined, delta: number) => {
    if (account && delta !== 0) effects[account] = (effects[account] ?? 0) + delta;
  };
  if (op.kind === "refund") add(op.account, op.amount);
  else add(op.account, -op.amount);
  if (op.kind === "transfer") add(op.toAccount, op.amount);
  return effects;
}

/** Decides one operation against the policy and the current state, without changing the state. */
export function evaluate(policy: Policy, input: unknown, state: GuardState): Decision {
  const structural = validateOperation(input);
  const id = isRecord(input) && typeof input.id === "string" ? input.id : "";
  if (structural.length)
    return { operationId: id, allowed: false, violations: structural, effects: {} };
  const op = input as Operation;
  const violations: Violation[] = [];
  const matched = policy.rules.filter((rule) => matches(rule, op));

  const currencies = new Set<string>([policy.currency]);
  for (const rule of matched) for (const c of rule.allowCurrencies ?? []) currencies.add(c);
  if (!currencies.has(op.currency))
    violations.push({
      code: "currency_not_allowed",
      message: `currency ${op.currency} is not allowed (allowed: ${[...currencies].sort().join(", ")})`,
    });

  if (op.idempotencyKey !== undefined && state.idempotencyKeys.includes(op.idempotencyKey))
    violations.push({
      code: "duplicate_operation",
      message: `idempotency key '${op.idempotencyKey}' was already used`,
    });

  for (const rule of matched) {
    const hit = (code: string, message: string) =>
      violations.push({ code, rule: rule.id, message });
    if (rule.deny) hit("denied", `rule '${rule.id}' denies this operation`);
    if (rule.requireIdempotencyKey && !op.idempotencyKey)
      hit("missing_idempotency_key", `rule '${rule.id}' requires an idempotency key`);
    if (rule.maxAmount !== undefined && op.amount > rule.maxAmount)
      hit("amount_over_limit", `amount ${op.amount} exceeds the limit ${rule.maxAmount}`);
    if (rule.maxUnits !== undefined && (op.units ?? 0) > rule.maxUnits)
      hit("units_over_limit", `units ${op.units ?? 0} exceed the limit ${rule.maxUnits}`);
    const w = rule.window;
    if (w) {
      const key = windowKey(op.at, w.period);
      const used = state.usage[`${rule.id}|${key}`] ?? { amount: 0, count: 0, units: 0 };
      if (w.maxAmount !== undefined && used.amount + op.amount > w.maxAmount)
        hit(
          "window_amount_exceeded",
          `${w.period} ${key}: ${used.amount} used + ${op.amount} exceeds ${w.maxAmount}`,
        );
      if (w.maxCount !== undefined && used.count + 1 > w.maxCount)
        hit(
          "window_count_exceeded",
          `${w.period} ${key}: limit of ${w.maxCount} operations reached`,
        );
      if (w.maxUnits !== undefined && used.units + (op.units ?? 0) > w.maxUnits)
        hit(
          "window_units_exceeded",
          `${w.period} ${key}: ${used.units} used + ${op.units ?? 0} exceeds ${w.maxUnits}`,
        );
    }
  }

  const effects = effectsOf(op);
  for (const [account, delta] of Object.entries(effects)) {
    if (delta >= 0) continue;
    const floor = policy.accounts?.[account]?.minBalance ?? 0;
    const after = (state.balances[account] ?? 0) + delta;
    if (after < floor)
      violations.push({
        code: "insufficient_balance",
        message: `account '${account}' would reach ${after}, below its floor ${floor}`,
      });
  }
  return { operationId: op.id, allowed: violations.length === 0, violations, effects };
}

/** Records an allowed operation into the state. */
export function apply(policy: Policy, op: Operation, decision: Decision, state: GuardState): void {
  for (const [account, delta] of Object.entries(decision.effects))
    state.balances[account] = (state.balances[account] ?? 0) + delta;
  if (op.idempotencyKey !== undefined) state.idempotencyKeys.push(op.idempotencyKey);
  for (const rule of policy.rules) {
    if (!rule.window || !matches(rule, op)) continue;
    const key = `${rule.id}|${windowKey(op.at, rule.window.period)}`;
    const used = state.usage[key] ?? { amount: 0, count: 0, units: 0 };
    state.usage[key] = {
      amount: used.amount + op.amount,
      count: used.count + 1,
      units: used.units + (op.units ?? 0),
    };
  }
}

/**
 * Dry run: evaluates operations in the given order against a private copy of the
 * state. Rejected operations leave no trace; nothing outside the result changes.
 */
export function simulate(
  policy: Policy,
  operations: unknown[],
  initial: GuardState = emptyState(),
): Simulation {
  const state: GuardState = structuredClone(initial);
  const decisions: Decision[] = [];
  for (const input of operations) {
    const decision = evaluate(policy, input, state);
    if (decision.allowed) apply(policy, input as Operation, decision, state);
    decisions.push(decision);
  }
  const allowed = decisions.filter((d) => d.allowed).length;
  return {
    decisions,
    allowed,
    rejected: decisions.length - allowed,
    balances: state.balances,
    usage: state.usage,
  };
}

export function formatSimulation(result: Simulation): string {
  const lines: string[] = [];
  for (const d of result.decisions) {
    lines.push(`${d.allowed ? "ALLOW " : "REJECT"} ${d.operationId || "(no id)"}`);
    for (const v of d.violations)
      lines.push(`       ${v.code}${v.rule ? ` [${v.rule}]` : ""}: ${v.message}`);
  }
  lines.push("");
  lines.push(`${result.allowed} allowed, ${result.rejected} rejected`);
  const accounts = Object.keys(result.balances).sort();
  if (accounts.length) {
    lines.push("Balances after dry run (minor units):");
    for (const a of accounts) lines.push(`  ${a}: ${result.balances[a]}`);
  }
  return `${lines.join("\n")}\n`;
}
