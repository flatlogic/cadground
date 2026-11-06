# Local development

Start the editor with `npm start`. Its UI listens on 127.0.0.1:5173 and its Node server on 127.0.0.1:5174. Set `CADGROUND_LOCAL_UI_PORT` and `CADGROUND_LOCAL_HUB_PORT` to different available ports if needed. Use the same hub port for the external MCP server. Set `CADGROUND_LOCAL_PROJECTS` for both processes to move project files to another directory. The default is `.local/projects` in the clone. Stop the server before moving saved projects.

## Built-in chat

Codex and Claude Code install with the npm dependencies. Use their native provider configuration. For interactive login, run `npm run local:login` for Codex or `npm run local:login -- --provider claude` for Claude. Opening a project leaves chat closed. Open the Chat panel to start the selected harness.

Kimi Code, OpenCode and Hermes Agent are optional installations. Install the CLI you use in the same OS environment as the Node server, configure its model provider and verify the CLI works. Their adapters launch `kimi acp`, `opencode acp` and `hermes acp`. Use the local chat selector or set defaults in `.local/chat.json`:

```json
{
  "defaultProvider": "opencode",
  "providers": {
    "opencode": {
      "command": "opencode",
      "args": ["acp"]
    }
  }
}
```

The optional file supports provider-specific `command`, `model`, `effort` and `env` fields. The three ACP adapters accept `args`. Restart CADground after editing this file. A desktop launcher may require an absolute executable path. Use the selected harness's own credentials or local inference configuration. Capabilities such as vision and tool calling depend on the harness and model. Chat reports launch or model errors when you use it.

## Working on the code

Run `npm test` and `npm run build`. To run a single test, use `npm test -- src/demoScenes.test.ts`. Keep the npm development dependencies installed for source use. Vite serves the frontend and the TypeScript loader runs the server.

The normal examples run from a browser and Node. Optional numerical reconstruction installs a Python environment with `npm run setup:poisson`. The broader `npm run setup:reconstruction` also builds a Linux C++ PolyFit worker and requires CGAL, Eigen, GLPK, GMP and MPFR. Hardware and scan size determine memory use. The prepared tower opens directly on the basic local setup.
