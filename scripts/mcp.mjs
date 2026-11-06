// Use the same local project directory and port as npm start, from any client cwd.
import { register } from "tsx/esm/api";

register();
const { localEnvironment } = await import("../src/codex/localMode.ts");
const env = localEnvironment(process.env);
const workspaceId = process.env.CADGROUND_WORKSPACE_ID;
if (workspaceId) env.CADGROUND_WORKSPACE_ID = workspaceId;
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
await import("../src/mcp/server.ts");
