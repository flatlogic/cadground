import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nodeScriptArgs } from "../nodeRuntime";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/** Own process group; external requests never inherit provider or task credentials. */
export class ExternalWorker implements Transport {
  readonly client = new Client({ name: "cadground-external-adapter", version: "1.0.0" });
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private process?: ChildProcessWithoutNullStreams;
  private readonly buffer = new ReadBuffer();
  private closing?: Promise<void>;
  private unreadBytes = 0;

  constructor(private readonly env: Record<string, string>) {}

  async connect(): Promise<void> { await this.client.connect(this); }

  async start(): Promise<void> {
    const child = spawn(process.execPath, nodeScriptArgs("src/mcp/server"), {
      cwd: fileURLToPath(new URL("../../", import.meta.url)), detached: true,
      stdio: ["pipe", "pipe", "pipe"], env: this.env,
    });
    this.process = child;
    child.on("error", (error) => this.onerror?.(error));
    child.on("close", () => this.onclose?.());
    child.stdout.on("data", (chunk: Buffer) => {
      try {
        this.unreadBytes += chunk.length;
        if (this.unreadBytes > 32 * 1024 * 1024) throw new Error("External MCP worker result exceeds 32 MB.");
        this.buffer.append(chunk);
        let message: JSONRPCMessage | null;
        while ((message = this.buffer.readMessage()) !== null) {
          this.unreadBytes = 0;
          this.onmessage?.(message);
        }
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error("Invalid external MCP worker output."));
        void this.close();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      // Tool logs may contain source file paths; retain them on the runtime only.
      console.error("[external MCP worker]", chunk.toString("utf8").slice(0, 4096));
    });
    await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.process || this.closing) throw new Error("External MCP worker is closed.");
    await new Promise<void>((resolve, reject) => this.process!.stdin.write(serializeMessage(message), (error) => error ? reject(error) : resolve()));
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.stopGroup();
    return this.closing;
  }

  private async stopGroup(): Promise<void> {
    const child = this.process;
    if (!child?.pid) return;
    const kill = (signal: NodeJS.Signals) => {
      try { process.kill(-child.pid!, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    };
    if (child.exitCode !== null || child.signalCode !== null) { kill("SIGKILL"); return; }
    const stopped = new Promise<void>((resolve) => child.once("close", () => resolve()));
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 2_000);
    await stopped;
    clearTimeout(timer);
    // Descendants could outlive their parent; terminate the still-owned group.
    kill("SIGKILL");
  }
}
