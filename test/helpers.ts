import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Policy, parsePolicy } from "../src/policy.ts";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const fixtures = join(root, "test", "fixtures");

export function fixturePolicy(): Policy {
  return parsePolicy(JSON.parse(readFileSync(join(fixtures, "budget-policy.json"), "utf8")));
}

export function payment(id: string, amount: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    kind: "payment",
    amount,
    currency: "EUR",
    at: "2026-03-14T09:00:00Z",
    account: "main",
    idempotencyKey: id,
    ...extra,
  };
}
