import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { ExternalWorker } from "./ExternalWorker";

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
}

describe("external MCP process ownership", () => {
  it("kills owned descendants after the worker group leader already exited", async () => {
    const leader = spawn(process.execPath, ["-e", `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(child.pid));
      process.exit(0);
    `], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const closed = new Promise<void>((resolve) => leader.once("close", () => resolve()));
    let output = "";
    leader.stdout.on("data", (chunk) => { output += chunk.toString(); });
    await closed;
    const descendant = Number(output);
    expect(descendant).toBeGreaterThan(0);
    expect(alive(descendant)).toBe(true);
    const worker = new ExternalWorker({});
    (worker as unknown as { process: typeof leader }).process = leader;
    try {
      await worker.close();
      await vi.waitFor(() => expect(alive(descendant)).toBe(false));
    } finally {
      if (alive(descendant)) process.kill(descendant, "SIGKILL");
    }
  });
});
