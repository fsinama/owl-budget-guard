/**
 * Minimal, dependency-free Model Context Protocol server over stdio.
 *
 * Implements the JSON-RPC 2.0 lifecycle (initialize, initialized, ping) and the
 * tools capability (tools/list, tools/call) with newline-delimited framing, as
 * specified for the MCP stdio transport.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema;
  handler: (args: Record<string, unknown>) => Promise<ToolResult> | ToolResult;
}

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Builds a text tool result, optionally with structured content. */
export function textResult(text: string, structured?: Record<string, unknown>): ToolResult {
  const result: ToolResult = { content: [{ type: "text", text }] };
  if (structured) result.structuredContent = structured;
  return result;
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function typeOf(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "number" && Number.isInteger(value)) return "integer";
  return typeof value;
}

/** Validates arguments against the subset of JSON Schema used by tool inputs. */
export function validateArguments(schema: JsonSchema, args: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) problems.push(`Missing required argument '${key}'`);
  }
  for (const [key, value] of Object.entries(args)) {
    const prop = schema.properties?.[key];
    if (!prop?.type || value === undefined) continue;
    const actual = typeOf(value);
    const ok = prop.type === actual || (prop.type === "number" && actual === "integer");
    if (!ok) problems.push(`Argument '${key}' must be of type ${prop.type}, got ${actual}`);
    if (ok && prop.enum && !prop.enum.includes(value)) {
      problems.push(`Argument '${key}' must be one of ${prop.enum.map(String).join(", ")}`);
    }
  }
  return problems;
}

export interface ServerInfo {
  name: string;
  version: string;
}

export class McpServer {
  private readonly tools = new Map<string, ToolDefinition>();
  readonly info: ServerInfo;
  readonly instructions: string | undefined;

  constructor(info: ServerInfo, tools: ToolDefinition[], instructions?: string) {
    this.info = info;
    this.instructions = instructions;
    for (const tool of tools) this.tools.set(tool.name, tool);
  }

  listTools(): Array<Omit<ToolDefinition, "handler">> {
    return [...this.tools.values()].map(({ handler: _handler, ...rest }) => rest);
  }

  /** Handles one decoded JSON-RPC message; returns the response, if any. */
  async handle(message: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
    const isRequest =
      message.id !== undefined && message.id !== null && typeof message.method === "string";
    if (!isRequest) return undefined;
    const id = message.id as string | number;
    try {
      const result = await this.dispatch(message.method as string, message.params ?? {});
      return { jsonrpc: "2.0", id, result };
    } catch (error) {
      const code = error instanceof RpcError ? error.code : -32603;
      return { jsonrpc: "2.0", id, error: { code, message: (error as Error).message } };
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "initialize": {
        const requested = String(params.protocolVersion ?? "");
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : SUPPORTED_PROTOCOL_VERSIONS[0];
        const result: Record<string, unknown> = {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.info,
        };
        if (this.instructions) result.instructions = this.instructions;
        return result;
      }
      case "ping":
        return {};
      case "tools/list":
        return { tools: this.listTools() };
      case "tools/call": {
        const name = String(params.name ?? "");
        const tool = this.tools.get(name);
        if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}`);
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const problems = validateArguments(tool.inputSchema, args);
        if (problems.length) return errorResult(problems.join("; "));
        try {
          return await tool.handler(args);
        } catch (error) {
          return errorResult((error as Error).message);
        }
      }
      default:
        throw new RpcError(-32601, `Method not found: ${method}`);
    }
  }

  /** Serves newline-delimited JSON-RPC on the given streams until input ends. */
  connectStdio(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
    const rl = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    const write = (msg: JsonRpcMessage) => output.write(`${JSON.stringify(msg)}\n`);
    const pending = new Set<Promise<void>>();
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let message: JsonRpcMessage;
      try {
        message = JSON.parse(line) as JsonRpcMessage;
      } catch {
        write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        return;
      }
      const task = this.handle(message).then((response) => {
        if (response) write(response);
      });
      pending.add(task);
      void task.finally(() => pending.delete(task));
    });
    return new Promise((resolve) => {
      rl.on("close", () => {
        void Promise.allSettled([...pending]).then(() => resolve());
      });
    });
  }
}
