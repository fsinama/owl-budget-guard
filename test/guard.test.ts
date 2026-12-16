import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { emptyState, evaluate, simulate, validateOperation, windowKey } from "../src/guard.ts";
import { validatePolicy } from "../src/policy.ts";
import { fixturePolicy, payment } from "./helpers.ts";

const codes = (d: { violations: { code: string }[] }) => d.violations.map((v) => v.code);

describe("policy", () => {
  it("accepts the fixture policy", () => {
    assert.deepEqual(validatePolicy(fixturePolicy()), []);
  });

  it("reports every structural problem", () => {
    const problems = validatePolicy({
      currency: "euro",
      rules: [
        { id: "a", maxAmount: 1.5 },
        { id: "a", window: { period: "week" } },
        { match: { kind: "wire" } },
      ],
    });
    assert.deepEqual(problems, [
      "currency must be a 3-letter ISO 4217 code",
      "rules[0].maxAmount must be a non-negative integer",
      "rules[1].id 'a' is duplicated",
      "rules[1].window.period must be 'day' or 'month'",
      "rules[1].window needs maxAmount, maxCount or maxUnits",
      "rules[2].id must be a string",
      "rules[2].match.kind must be one of payment, refund, transfer, api_call",
    ]);
  });
});

describe("evaluate", () => {
  const policy = fixturePolicy();

  it("allows an operation inside every limit and reports its effect", () => {
    const d = evaluate(policy, payment("p1", 30000), emptyState({ main: 100000 }));
    assert.equal(d.allowed, true);
    assert.deepEqual(d.effects, { main: -30000 });
  });

  it("rejects float amounts instead of rounding them", () => {
    assert.deepEqual(codes({ violations: validateOperation(payment("p1", 19.99)) }), [
      "non_integer_amount",
    ]);
    assert.deepEqual(codes({ violations: validateOperation(payment("p1", -5)) }), [
      "invalid_amount",
    ]);
  });

  it("applies per-operation limits, idempotency and deny rules", () => {
    const state = emptyState({ main: 1000000 });
    assert.deepEqual(codes(evaluate(policy, payment("p1", 50001), state)), ["amount_over_limit"]);
    assert.deepEqual(
      codes(evaluate(policy, payment("p1", 100, { idempotencyKey: undefined }), state)),
      ["missing_idempotency_key"],
    );
    assert.deepEqual(codes(evaluate(policy, payment("p1", 100, { category: "gambling" }), state)), [
      "denied",
    ]);
  });

  it("checks currencies against the policy and matching rules", () => {
    const state = emptyState({ main: 1000 });
    assert.deepEqual(codes(evaluate(policy, payment("p1", 100, { currency: "USD" }), state)), [
      "currency_not_allowed",
    ]);
    const refund = { ...payment("r1", 100, { currency: "USD" }), kind: "refund" };
    assert.equal(evaluate(policy, refund, state).allowed, true);
  });

  it("enforces account floors on debits and both sides of a transfer", () => {
    assert.deepEqual(codes(evaluate(policy, payment("p1", 500), emptyState({ main: 499 }))), [
      "insufficient_balance",
    ]);
    const transfer = {
      id: "t1",
      kind: "transfer",
      amount: 45000,
      currency: "EUR",
      at: "2026-03-14T12:00:00Z",
      account: "savings",
      toAccount: "main",
    };
    const blocked = evaluate(policy, transfer, emptyState({ savings: 50000 }));
    assert.match(blocked.violations[0]?.message ?? "", /would reach 5000, below its floor 10000/);
    const ok = evaluate(policy, transfer, emptyState({ savings: 55000 }));
    assert.deepEqual(ok.effects, { savings: -45000, main: 45000 });
  });

  it("computes windows in UTC from the operation timestamp", () => {
    assert.equal(windowKey("2026-03-14T23:30:00-02:00", "day"), "2026-03-15");
    assert.equal(windowKey("2026-03-31T23:30:00-02:00", "month"), "2026-04");
  });
});

describe("simulate", () => {
  const policy = fixturePolicy();

  it("accumulates window usage and skips rejected operations", () => {
    const result = simulate(
      policy,
      [
        payment("a", 30000),
        payment("b", 40000),
        payment("c", 20000),
        payment("d", 5000),
        payment("e", 5000, { at: "2026-03-15T00:00:00Z" }),
      ],
      emptyState({ main: 200000 }),
    );
    assert.deepEqual(
      result.decisions.map((d) => d.allowed),
      [true, true, false, true, true],
    );
    assert.deepEqual(codes(result.decisions[2] as never), ["window_amount_exceeded"]);
    assert.equal(result.balances.main, 200000 - 30000 - 40000 - 5000 - 5000);
    assert.deepEqual(result.usage["daily-spend|2026-03-14"], { amount: 75000, count: 3, units: 0 });
  });

  it("caps operation counts and API units per window", () => {
    const call = (id: string, units: number, amount = 10) => ({
      id,
      kind: "api_call",
      amount,
      currency: "EUR",
      at: "2026-03-10T08:00:00Z",
      provider: "openrouter",
      units,
    });
    const result = simulate(policy, [
      call("a", 20000),
      call("b", 20001),
      call("c", 20000),
      call("d", 10001),
      call("e", 10000),
      call("f", 0, 481),
    ]);
    assert.deepEqual(
      result.decisions.map((d) => codes(d).join(",")),
      ["", "units_over_limit", "", "window_units_exceeded", "", "window_amount_exceeded"],
    );
  });

  it("rejects a replayed idempotency key and leaves the caller state untouched", () => {
    const state = emptyState({ main: 1000 });
    const result = simulate(policy, [payment("a", 100), payment("a", 100)], state);
    assert.deepEqual(codes(result.decisions[1] as never), ["duplicate_operation"]);
    assert.deepEqual(state, emptyState({ main: 1000 }));
    assert.equal(result.balances.main, 900);
  });

  it("is deterministic", () => {
    const ops = [payment("a", 30000), payment("b", 60000), payment("c", 100)];
    const first = simulate(policy, ops, emptyState({ main: 50000 }));
    assert.deepEqual(simulate(policy, ops, emptyState({ main: 50000 })), first);
  });
});
