# Local development

This guide covers a source clone. For the ready-built application, see [the npm package](npm-package.md). Its `cadground` command uses `~/CADground/` for data and runs without development dependencies.

Start the editor with `npm start`. Its UI listens on 127.0.0.1:5173 and its Node server on 127.0.0.1:5174. Set `CADGROUND_LOCAL_UI_PORT` and `CADGROUND_LOCAL_HUB_PORT` to different available ports if needed. Use the same hub port for the external MCP server. Set `CADGROUND_LOCAL_PROJECTS` for both processes to move project files to another directory. The default is `.local/projects` in the clone. Stop the server before moving saved projects.

The browser displaying the 3D scene needs working WebGL2. For graphics errors, embedded browsers or a VM without GPU acceleration, see [graphics troubleshooting](graphics-troubleshooting.md). That guide also covers software rendering and using a local browser with a remote server.

## Built-in chat

Codex installs with the npm dependencies. Claude Code is an optional external ACP connector: follow the [Claude setup steps in the README](../README.md#using-claude-special-treatment-included). For interactive login, run `npm run local:login` for Codex or, after installing the connector, `npm run local:login -- --provider claude` for Claude. The latter runs the connector's `--cli auth login` command. Opening a project leaves chat closed. Open the Chat panel to start the selected harness.

CADground preserves your harness's environment variables, including API keys, provider endpoints, proxies and custom variables referenced by its configuration. Start CADground from the same terminal environment where the harness works. CADground's own Cloud deployment settings are reset for local use.

If chat reports **“Missing environment variable”**, check the variable named by your provider configuration. For example, an AppWizzy-configured Codex provider may use `PROJECT_UUID`; CADground itself does not require it. Earlier CADground versions removed these variables during local startup. Update CADground and restart its server to apply the fix; refreshing the browser alone does not restart the agent's environment.

Leave **Model → Automatic (recommended)** selected to start chatting. With Codex, CADground defaults to **Astra 6.3** (`gpt-6.3-astra`) when the harness lists it. An explicit CADground model setting takes precedence; if the preferred model is unavailable, Automatic uses an available harness default. Other harnesses use their own configured or recommended default. Old saved selections that are no longer listed return to Automatic. The dropdown shows discovered models; **Advanced: custom model…** is available for a deployment ID that the harness does not list. Thinking effort follows the selected model's supported options.

If Codex rejects an automatically chosen model before producing output or using tools, CADground refreshes the list and retries once with another listed model in the same account. The chat shows the replacement model. Explicit model choices, authentication/network failures and tasks that have already started work are not retried automatically. Provider errors remain available in Details.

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

The optional file supports provider-specific `command`, `model`, `effort` and `env` fields. All four ACP integrations (Claude, Kimi, OpenCode and Hermes) accept `args`; Claude defaults to `claude-agent-acp` with no arguments. Restart CADground after editing this file. A desktop launcher may require an absolute executable path. Use the selected harness's own credentials or local inference configuration. Capabilities such as vision and tool calling depend on the harness and model. Chat reports launch or model errors when you use it.

### Answering an agent's questions

Clarifications appear as **Question for you** cards above the message box. Choose an option or type your own answer, then select **Send answer**. **Skip** leaves the choice unresolved. Questions and submitted answers are saved with the conversation; unfinished answer drafts survive a browser refresh.

The agent can continue independent work while a question is open. Codex receives answers during its current task. Claude Code, Kimi Code, OpenCode and Hermes Agent deliver answers as the next message in the same native session after the current task finishes. If the task has already ended, sending an answer starts its continuation. A failed delivery stays visible and can be retried.

For example: “Ask me whether to use metric, imperial, or both for a survey report. While I decide, outline three report sections.” The agent should use CADground's `ask_question` tool. Tool permission approvals retain their existing behavior.

## Working on the code

### Custom examples

The included catalog is `src/demoCatalog.json`. A deployment can supply another JSON file with the same `featured`, `additional` and `legacy` arrays. Set `CADGROUND_LOCAL_DEMO_CATALOG` to its absolute path before `npm start`. Set `CADGROUND_LOCAL_ASSET_ROOT` to a directory containing its `scenes/` folder. If the scene folder links to an external dataset library, also set `CADGROUND_LOCAL_DEMO_LIBRARY_ROOT` to that library's absolute path. These settings change the examples without changing editor source. They do not grant a dataset license.

For `npm run build` and a separately started server, use `CADGROUND_DEMO_CATALOG`, `CADGROUND_ASSET_ROOT` and `CADGROUND_DEMO_LIBRARY_ROOT` directly. Use the same catalog when building the browser and starting Node, and rebuild after changing it. Gallery thumbnails must be available in `public/` at the paths specified in the catalog. Without these settings, the included examples and normal local startup are unchanged. Invalid catalog paths or JSON fail at startup/build.

### Validation

Run `npm test`, `npm run build` and `npm run test:startup`. To run a single test, use `npm test -- src/demoScenes.test.ts`. Keep the npm development dependencies installed for source use. Vite serves the frontend and the TypeScript loader runs the server. For packaging changes, also run `npm run package` followed by `npm run test:package`; this installs the tarball outside the source tree and checks startup, both included scans, WebSocket transport, MCP, native harness executables and project persistence across a reinstall. CI runs this installation check on all three operating systems.

The startup check starts the local editor on available ports, checks its HTTP endpoints, and connects to stdio MCP from a different working directory containing spaces. It uses a temporary project directory, stops its own processes, and removes that test data when finished. It does not call a model provider. CI runs installation, build and this check on Ubuntu, Windows and macOS with Node.js 24; the full unit/integration suite runs on Ubuntu. Browser rendering and live provider authentication still need an interactive check such as the [first-measurement walkthrough](first-measurement.md).

The normal examples run from a browser and Node. Optional numerical reconstruction installs a Python environment with `npm run setup:poisson`. The broader `npm run setup:reconstruction` also builds a Linux C++ PolyFit worker and requires CGAL, Eigen, GLPK, GMP and MPFR. Hardware and scan size determine memory use. The prepared tower opens directly on the basic local setup.
