export const OPERATION_KINDS = ["payment", "refund", "transfer", "api_call"] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export type WindowPeriod = "day" | "month";

export interface RuleMatch {
  kind?: OperationKind;
  category?: string;
  provider?: string;
  account?: string;
}

export interface RuleWindow {
  period: WindowPeriod;
  maxAmount?: number;
  maxCount?: number;
  maxUnits?: number;
}

export interface Rule {
  id: string;
  match?: RuleMatch;
  /** Largest amount of a single operation, in minor units. */
  maxAmount?: number;
  /** Largest unit count (tokens, requests) of a single operation. */
  maxUnits?: number;
  allowCurrencies?: string[];
  requireIdempotencyKey?: boolean;
  deny?: boolean;
  window?: RuleWindow;
}

export interface AccountPolicy {
  /** Lowest balance the account may reach, in minor units (default 0). */
  minBalance?: number;
}

export interface Policy {
  /** ISO 4217 code every operation must use unless a rule allows others. */
  currency: string;
  accounts?: Record<string, AccountPolicy>;
  rules: Rule[];
}

export interface Operation {
  id: string;
  kind: OperationKind;
  /** Minor units (cents). Always a non-negative integer. */
  amount: number;
  currency: string;
  /** ISO 8601 instant; windows are computed in UTC from this value only. */
  at: string;
  account?: string;
  toAccount?: string;
  category?: string;
  provider?: string;
  units?: number;
  idempotencyKey?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMinorUnits(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isCurrency(value: unknown): value is string {
  return typeof value === "string" && /^[A-Z]{3}$/.test(value);
}

/** Returns the problems that make a policy document unusable; empty when valid. */
export function validatePolicy(input: unknown): string[] {
  const problems: string[] = [];
  if (!isRecord(input)) return ["policy must be an object"];
  if (!isCurrency(input.currency)) problems.push("currency must be a 3-letter ISO 4217 code");
  if (input.accounts !== undefined) {
    if (!isRecord(input.accounts)) problems.push("accounts must be an object");
    else
      for (const [name, account] of Object.entries(input.accounts)) {
        if (!isRecord(account)) problems.push(`accounts.${name} must be an object`);
        else if (account.minBalance !== undefined && !Number.isSafeInteger(account.minBalance))
          problems.push(`accounts.${name}.minBalance must be an integer in minor units`);
      }
  }
  if (!Array.isArray(input.rules)) return [...problems, "rules must be an array"];
  const seen = new Set<string>();
  input.rules.forEach((rule: unknown, index: number) => {
    const where = `rules[${index}]`;
    if (!isRecord(rule)) {
      problems.push(`${where} must be an object`);
      return;
    }
    if (typeof rule.id !== "string" || !rule.id) problems.push(`${where}.id must be a string`);
    else if (seen.has(rule.id)) problems.push(`${where}.id '${rule.id}' is duplicated`);
    else seen.add(rule.id);
    for (const key of ["maxAmount", "maxUnits"] as const) {
      if (rule[key] !== undefined && !isMinorUnits(rule[key]))
        problems.push(`${where}.${key} must be a non-negative integer`);
    }
    if (rule.allowCurrencies !== undefined) {
      if (!Array.isArray(rule.allowCurrencies) || !rule.allowCurrencies.every(isCurrency))
        problems.push(`${where}.allowCurrencies must be a list of ISO 4217 codes`);
    }
    if (rule.match !== undefined) {
      if (!isRecord(rule.match)) problems.push(`${where}.match must be an object`);
      else if (
        rule.match.kind !== undefined &&
        !OPERATION_KINDS.includes(rule.match.kind as OperationKind)
      )
        problems.push(`${where}.match.kind must be one of ${OPERATION_KINDS.join(", ")}`);
    }
    if (rule.window !== undefined) {
      if (!isRecord(rule.window)) {
        problems.push(`${where}.window must be an object`);
        return;
      }
      if (rule.window.period !== "day" && rule.window.period !== "month")
        problems.push(`${where}.window.period must be 'day' or 'month'`);
      const limits = ["maxAmount", "maxCount", "maxUnits"] as const;
      for (const key of limits) {
        if (rule.window[key] !== undefined && !isMinorUnits(rule.window[key]))
          problems.push(`${where}.window.${key} must be a non-negative integer`);
      }
      if (limits.every((key) => (rule.window as Record<string, unknown>)[key] === undefined))
        problems.push(`${where}.window needs maxAmount, maxCount or maxUnits`);
    }
  });
  return problems;
}

export function parsePolicy(input: unknown): Policy {
  const problems = validatePolicy(input);
  if (problems.length) throw new Error(`Invalid policy: ${problems.join("; ")}`);
  return input as Policy;
}
