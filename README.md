# CADground

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache_2.0-blue)](LICENSE)
[![Latest release](https://img.shields.io/badge/release-latest-blue)](https://github.com/flatlogic/cadground/releases/latest)
[![Checks](https://github.com/flatlogic/cadground/actions/workflows/editor.yml/badge.svg?branch=master)](https://github.com/flatlogic/cadground/actions/workflows/editor.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)](#run-it-locally)
[![MCP](https://img.shields.io/badge/MCP-supported-6554c0)](#connect-your-ai-agent)
[![Agent skill](https://img.shields.io/badge/agent-skill-6554c0)](.agents/skills/cadground/SKILL.md)

CADground is a 3D workspace for AI agents working with real-world scans.

It lets your agent fly around a captured site, look at it from different angles, take pictures, do measurements and reconstruct editable CAD geometry. Think of an engineer visiting a site to inspect and measure it: CADground gives an AI agent a similar set of tools to work with the captured 3D scene.

Capture the site, open the scan and point your agent at what you need measured or reconstructed. It does the navigation and measurement work, and you review the results against the original scan.

A joint project by [Optelos](https://optelos.com/) and [Flatlogic](https://flatlogic.com/).

![Chat beside the 3D workspace: the agent flies its virtual drone around the roof and measures the ridge endpoints](docs/media/roof-inspection.png)

**Chat → AI agent → virtual drone → measurements in the 3D scene.** Follow the agent in Drone POV and review its result beside your request.

[Make your first measurement](docs/first-measurement.md) · [Use CADground Cloud](https://cadground.ai/)

<details>
<summary>Watch a 40-second demo: Chat drives the virtual drone and measures the roof</summary>

![A real Chat request drives the agent's virtual drone, inspection pictures and a roof measurement, with Chat and the 3D workspace visible together](docs/media/first-measurement.gif)

[Download the full-resolution MP4](docs/media/first-measurement.mp4?raw=true). Recorded with built-in Chat and the included Roof inspection scan; waiting periods are shortened. The walkthrough links the inspection picture, endpoint coordinates and measured result.

</details>

## Choose how to run it

| | Open source on your computer | [CADground Cloud](https://cadground.ai/) |
| --- | --- | --- |
| Getting started | Clone this repository, or install the prepared application package | Sign in and open a project in your browser |
| Running the editor | You run the local server and keep it updated | CADground runs and updates the hosted service |
| Projects and files | Stored on your disk; you manage backups | Stored in your Cloud project |
| AI agents | Connect your own MCP client or use built-in harness connections with your provider configuration | Hosted AI access and usage are managed by your Cloud plan; external agent access depends on the plan |
| Cost | No CADground subscription for the local editor; your chosen model provider may charge for AI | Free and commercial plans; see [current plans](https://cadground.ai/pricing/) |
| Help | Repository documentation and GitHub issues | Cloud support and enterprise arrangements through CADground |

Both use the shared CADground editor. Local use needs no Cloud account. Connecting an agent to a remote model provider can send prompts, pictures and tool results to that provider, even when the project itself is stored locally.

The application consists of a browser UI for point clouds, meshes and CAD geometry, plus a local Node.js server for project files and agent connections. Agents use the Model Context Protocol (MCP) to interact with the scene.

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

Follow the [first-measurement walkthrough](docs/first-measurement.md) for a complete example with an inspection picture, measured endpoints and a saved result. It also covers common setup problems.

### Install the application package

For internal testing, download the `npm-package` artifact from a successful [package check](https://github.com/flatlogic/cadground/actions/workflows/editor.yml), unzip it, and install its tarball:

```sh
npm install --global /path/to/cadground-0.2.0.tgz
cadground
```

This runs the built application and opens your browser. It stores projects in `~/CADground/projects`, outside the installation. Node.js 24 is required; Git and build tools are unnecessary. The npm registry release is still being prepared. [Package installation, agent connection and updates](docs/npm-package.md)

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

For the tower, download [cadground-transmission-tower-22-v1.zip](https://github.com/flatlogic/cadground/releases/download/v0.1.0/cadground-transmission-tower-22-v1.zip) (the unchanged survey asset from 0.1.0). Its SHA-256 is `080d14d55a93015a0f9555e7c4b76164be88a97e78efb4d24a53ef0af6cf9348`. From the root of your clone, run `unzip -n /path/to/cadground-transmission-tower-22-v1.zip`. In PowerShell use `Expand-Archive -LiteralPath 'C:/Downloads/cadground-transmission-tower-22-v1.zip' -DestinationPath . -Force`. Select the tower in the same gallery. The archive contains prepared geometry, a conversion manifest and the Optelos notice. Loading it uses the included COPC data and requires no survey conversion.

## Development and licensing

Run `npm test` for the test suite, `npm run build` to type-check and build the frontend, and `npm run test:startup` to check local startup and MCP without model credentials. CI runs installation, build and startup checks on Linux, Windows and macOS; the full test suite runs on Linux. See the [local development guide](docs/local-development.md) for configurable ports, project storage, built-in AI and optional geometry tools. For fixes and suggestions, read [CONTRIBUTING.md](CONTRIBUTING.md). Release changes and upgrade instructions are in the [changelog](CHANGELOG.md).

Copyright 2026 Optelos and Flatlogic. CADground-owned source is licensed under Apache 2.0. The font, model catalog, dependencies and example datasets carry their own terms. [License](LICENSE) · [Copyright and project attribution](NOTICE) · [Third-party notices and scene credits](THIRD_PARTY_NOTICES.md)
