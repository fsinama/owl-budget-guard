import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { emptyState, formatSimulation, simulate, VERSION } from "./guard.ts";
import { type Policy, parsePolicy, validatePolicy } from "./policy.ts";
import { createGuardServer } from "./server.ts";

const HELP = `Usage: owl-budget-guard <command> [options]

Commands:
  check <operations.json>   Dry-run a list of operations against the policy
  policy                    Validate the policy file
  serve                     Run the MCP server on stdio

Options:
  --policy <file>     Policy file (default: ./budget-policy.json)
  --balances <file>   Starting balances by account, in minor units
  --json              Print the result as JSON

Exit codes: 0 every operation allowed, 1 at least one rejected or invalid policy, 2 usage error.
`;

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
}

const defaultIO: CliIO = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  cwd: process.cwd(),
};

function readJson(path: string, cwd: string): unknown {
  return JSON.parse(readFileSync(resolve(cwd, path), "utf8"));
}

export async function run(argv: string[], io: CliIO = defaultIO): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        policy: { type: "string", default: "budget-policy.json" },
        balances: { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    io.stderr(`${(error as Error).message}\n`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, file] = positionals;
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command) {
    io.stdout(HELP);
    return values.help ? 0 : 2;
  }
  if (!["check", "policy", "serve"].includes(command)) {
    io.stderr(`Unknown command '${command}'\n\n${HELP}`);
    return 2;
  }
  try {
    const raw = readJson(String(values.policy), io.cwd);
    if (command === "policy") {
      const problems = validatePolicy(raw);
      for (const p of problems) io.stderr(`${p}\n`);
      if (!problems.length) io.stdout(`Policy is valid: ${(raw as Policy).rules.length} rules\n`);
      return problems.length ? 1 : 0;
    }
    const policy = parsePolicy(raw);
    if (command === "serve") {
      await createGuardServer(policy).connectStdio();
      return 0;
    }
    if (!file) {
      io.stderr("check needs an operations file\n");
      return 2;
    }
    const operations = readJson(file, io.cwd);
    if (!Array.isArray(operations)) {
      io.stderr("the operations file must contain a JSON array\n");
      return 2;
    }
    const balances = values.balances ? readJson(String(values.balances), io.cwd) : {};
    const result = simulate(policy, operations, emptyState(balances as Record<string, number>));
    io.stdout(values.json ? `${JSON.stringify(result, null, 2)}\n` : formatSimulation(result));
    return result.rejected ? 1 : 0;
  } catch (error) {
    io.stderr(`${(error as Error).message}\n`);
    return 1;
  }
}
