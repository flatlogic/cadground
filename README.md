# CADground

CADground is a 3D workspace for AI agents working with real-world scans. A browser displays point clouds, meshes and editable CAD geometry. A local Node.js server keeps your projects on disk and connects your agent to the scene through the Model Context Protocol (MCP).

A joint project by [Optelos](https://optelos.com/) and [Flatlogic](https://flatlogic.com/).

## Run it locally

Install Git and Node.js 24 with npm. Then run:

```sh
git clone https://github.com/flatlogic/cadground.git
cd cadground
npm ci
npm start
```

Open **http://127.0.0.1:5173/** in a WebGL2-capable browser. Select **Roof inspection** or **Scaniverse room**, then **Use this demo**. The first installation downloads npm dependencies. Both examples ship in ordinary Git and work offline after installation. You can use the editor and an external MCP client before configuring built-in AI.

Keep the browser tab open while an agent measures or edits geometry. Press Ctrl+C in the terminal to stop the server. Run `npm start` again and open the existing project to continue. Local projects and outputs are under `.local/projects/` by default.

## Open a CAD model

Drop a STEP/STP, IFC, OBJ, STL, GLB or mesh PLY into the project launcher. For Revit, export the model as IFC. Select **Start with these files**. IFC objects retain their element IDs and properties. For STEP export, CADground uses the original STEP surfaces and solids with their placement. You can also add a scan to the same project.

## Connect your AI agent

Give your agent the repository URL and ask it to follow [AGENTS.md](AGENTS.md). If its client supports stdio MCP, configure a server named `cadground`. Replace the example path with the absolute path to your clone:

```json
{
  "mcpServers": {
    "cadground": {
      "command": "node",
      "args": ["/absolute/path/to/cadground/scripts/mcp.mjs"]
    }
  }
}
```

On Windows, use a path such as `C:/projects/cadground/scripts/mcp.mjs`. A graphical client with a different PATH may need the absolute Node 24 executable. The server starts from any working directory. In clients with a different configuration format, use the same command and argument.

Try asking *“Find my open CADground project, take a picture, and measure the distance between two visible scan points. Tell me which points you measured and the units.”* The client can call `list_workspaces` and `select_workspace` to choose the project. Built-in chat also supports Codex, Claude Code, Kimi Code, OpenCode and Hermes Agent. [Local configuration](docs/local-development.md)

## Examples

| Example | Geometry | Availability |
| --- | --- | --- |
| Roof inspection | Textured mesh from a drone survey. Point view shows mesh vertices. | Included, 16.1 MB |
| Scaniverse room | 681,270 colored LiDAR points from an indoor scan | Included, 10.2 MB |
| Transmission tower 22 | 52,294,655 measured survey points plus an aligned textured mesh | Separate download, 346.7 MB |

For the tower, download `cadground-transmission-tower-22-v1.zip` from the [CADground releases](https://github.com/flatlogic/cadground/releases). Its SHA-256 is `080d14d55a93015a0f9555e7c4b76164be88a97e78efb4d24a53ef0af6cf9348`. From the root of your clone, run `unzip -n /path/to/cadground-transmission-tower-22-v1.zip`. In PowerShell use `Expand-Archive -LiteralPath 'C:/Downloads/cadground-transmission-tower-22-v1.zip' -DestinationPath . -Force`. Select the tower in the same gallery. The archive contains prepared geometry, a conversion manifest and the Optelos notice. Loading it uses the included COPC data and requires no survey conversion.

## Development and licensing

Run `npm test` for the test suite and `npm run build` to type-check and build the frontend. See the [local development guide](docs/local-development.md) for configurable ports, project storage, built-in AI and optional geometry tools. For fixes and suggestions, read [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright 2026 Optelos and Flatlogic. CADground-owned source is licensed under Apache 2.0. The font, model catalog, dependencies and example datasets carry their own terms. [License](LICENSE) · [Copyright and project attribution](NOTICE) · [Third-party notices and scene credits](THIRD_PARTY_NOTICES.md)
