# CADground
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-flatlogic-cadground-ce7a1d10/badge.svg)](https://www.tensorblock.co/mcp/servers/github-flatlogic-cadground-ce7a1d10)


[![License: GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-blue)](LICENSE)
[![npm version](https://img.shields.io/npm/v/cadground)](https://www.npmjs.com/package/cadground)
[![Latest release](https://img.shields.io/badge/release-latest-blue)](https://github.com/flatlogic/cadground/releases/latest)
[![Checks](https://github.com/flatlogic/cadground/actions/workflows/editor.yml/badge.svg?branch=master)](https://github.com/flatlogic/cadground/actions/workflows/editor.yml)
[![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)](#install-and-run)
[![MCP](https://img.shields.io/badge/MCP-supported-6554c0)](#connect-your-ai-agent)
[![Agent skill](https://img.shields.io/badge/agent-skill-6554c0)](.agents/skills/cadground/SKILL.md)

CADground is an open-source 3D agent harness for working with real-world scans.

Give your agent eyes, movement, and tools in 3D. It navigates captured sites with a virtual drone, takes measurements, builds editable CAD geometry, and checks its work against the original scan—all in a workspace you can follow.

Capture the site, open the scan and point your agent at what you need measured or reconstructed. It does the navigation and measurement work, and you review the results against the original scan.

A joint project by [Optelos](https://optelos.com/) and [Flatlogic](https://flatlogic.com/).

![A real-world room scan compared with editable CAD, followed by a dimensioned floor plan and an individually editable CAD part](docs/media/e1-scan-to-cad.gif)

**From a real-world scan to editable CAD and a dimensioned floor plan.**

[Make your first measurement](docs/first-measurement.md) · [Use CADground Cloud](https://cadground.ai/)

<details>
<summary>Watch a 40-second demo: Chat drives the virtual drone and measures the roof</summary>

![A real Chat request drives the agent's virtual drone, inspection pictures and a roof measurement, with Chat and the 3D workspace visible together](docs/media/first-measurement.gif)

[Download the full-resolution MP4](docs/media/first-measurement.mp4?raw=true). Recorded with built-in Chat and the included Roof inspection scan; waiting periods are shortened. The walkthrough links the inspection picture, endpoint coordinates and measured result.

</details>

<a name="run-it-locally"></a>

## Install and run

Install Node.js 24 with npm, then run the [published application](https://www.npmjs.com/package/cadground):

```sh
npx cadground@latest
```

This downloads CADground from npm, starts the local server and opens **http://127.0.0.1:5173/** in your browser. Git, a source build and a CADground Cloud account are unnecessary.

Select **Roof inspection** or **Scaniverse room**, then **Use this demo**. Both examples are included and work offline after installation. You can use the editor and an external MCP client before configuring built-in AI.

Seeing **“Error creating WebGL context”**? Follow [graphics troubleshooting](docs/graphics-troubleshooting.md) for browser settings, virtual machines, remote desktops and software rendering. The browser displaying the scene needs working WebGL2, including when that browser runs inside a VM.

Keep the browser tab open while an agent measures or edits geometry. Press Ctrl+C in the terminal to stop the server. Run `npx cadground@latest` again and open the existing project to continue. Projects and outputs are stored in `~/CADground/projects`, outside the installation and npm cache.

Follow the [first-measurement walkthrough](docs/first-measurement.md) for a complete example with an inspection picture, measured endpoints and a saved result. It also covers common setup problems.

<details>
<summary>Install the command permanently</summary>

### Install the command permanently

To launch with the shorter `cadground` command:

```sh
npm install --global cadground@latest
cadground
```

Run the same install command to update. Both installation methods use the same `~/CADground/` data folder. [Package installation, agent connection and updates](docs/npm-package.md)

</details>

<details>
<summary>Alternative: clone and run from source</summary>

### Clone and run from source

For source development, install Git as well as Node.js 24, then run:

```sh
git clone https://github.com/flatlogic/cadground.git
cd cadground
npm ci
npm start
```

Open **http://127.0.0.1:5173/**. The source installation stores projects and outputs under `.local/projects/` in your clone. Run `npm start` again to continue. See the [local development guide](docs/local-development.md) for configuration.

</details>

<details>
<summary>Compare local installation and CADground Cloud</summary>

### Choose how to run it

| | Open source on your computer | [CADground Cloud](https://cadground.ai/) |
| --- | --- | --- |
| Getting started | Run `npx cadground@latest`, install the command globally, or clone this repository | Sign in and open a project in your browser |
| Running the editor | You run the local server and keep it updated | CADground runs and updates the hosted service |
| Projects and files | Stored on your disk; you manage backups | Stored in your Cloud project |
| AI agents | Connect your own MCP client or use built-in harness connections with your provider configuration | Hosted AI access and usage are managed by your Cloud plan; external agent access depends on the plan |
| Cost | No CADground subscription for the local editor; your chosen model provider may charge for AI | Free and commercial plans; see [current plans](https://cadground.ai/pricing/) |
| Help | Repository documentation and GitHub issues | Cloud support and enterprise arrangements through CADground |

Both use the shared CADground editor. Local use needs no Cloud account. Connecting an agent to a remote model provider can send prompts, pictures and tool results to that provider, even when the project itself is stored locally.

</details>

## How the 3D agent harness works

**Observe → navigate → measure → construct → inspect → refine.**

Your scan is the environment: point clouds and textured meshes preserve the captured site. The agent navigates with a virtual drone and takes pictures to inspect surfaces, choose measurement points, and check its work from different angles.

Through the Model Context Protocol (MCP), CADground gives the agent tools to measure the scan, create and edit CAD geometry, and compare the result with the source. It can act, inspect the result, and refine its next step in the same scene.

You share that workspace with the agent: follow its view, review marked measurements and geometry, and ask for corrections in chat. The browser displays the scene; a local Node.js server keeps project files on disk and connects the agent to the tools.

![Chat beside the 3D workspace: the agent flies its virtual drone around the roof and measures the ridge endpoints](docs/media/roof-inspection.png)

**Chat → AI agent → virtual drone → measurements in the 3D scene.** Follow the agent in Drone POV and review its result beside your request.

<a name="from-a-scan-to-measurements-reports-and-cad"></a>

## How to use CADground

**Capture → Upload → Ask your agent → Review → Export.**

Capture a place once, then let your agent explore it, take inspection pictures, measure what you need and prepare the deliverables. You can use built-in Chat or [connect your own AI agent](#connect-your-ai-agent).

<details>
<summary>Step-by-step workflow: from a scan to measurements, reports and CAD</summary>

### 1. Capture your place

Scan a room, terrace or equipment area with a phone app such as [Scaniverse](https://www.nianticspatial.com/products/capture) or [Polycam](https://learn.poly.cam/hc/en-us/articles/36655587097620-How-to-Use-Space-Mode-with-LiDAR-enabled-devices). Choose a capture mode that exports a mesh; **GLB** is a convenient way to bring its geometry and textures into CADground. Export availability depends on the app, device and plan.

For roofs, buildings or larger sites, use a drone survey or laser scan. Process photographs into a point cloud or mesh in your capture software first. CADground also opens **PLY and PCD point clouds** and **E57 surveys**. Capture the surfaces you want measured, including the sides of openings and equipment, and record a known physical dimension to check the scan's scale.

You can also start with a client's existing scan or one of the [included examples](#examples).

### 2. Open the scan or model

Name your project, drop in the files, select **Scene to open**, then click **Start with these files**. For a captured mesh, choose **Open as → Scan** to use it as the measurement source. Check that the important surfaces are visible and confirm the units against your known dimension.

Already have a design or equipment model? Use **File → Import 3D Model…** to add a [supported CAD model](#open-a-cad-model) to the same project so the agent can compare it with the captured site. Ask it to confirm scale and alignment before comparing positions or clearances.

### 3. Add the information the agent needs

Use **Files → Upload files** to add floor plans, reference photos, equipment datasheets, requirements, a report template or a previous report to follow. A PDF plan helps explain the task; a STEP or IFC model provides geometry to place and compare. Name the files in your request and explain what each one is for.

For example:

> Use `ac-unit.pdf` for the unit dimensions and service clearances, `roof-plan.pdf` for the proposed location, and `report-template.docx` for the report structure. Check whether the unit fits beside the existing equipment. Show the measured gaps and any places the scan does not cover.

### 4. Ask your agent to inspect and measure

Describe the result you want in plain language. Keep **Chat** beside the 3D view and turn on **Drone POV** to follow the agent flying around the scene, taking pictures and choosing measurement points.

> Fly around this room, take a top-down picture and measure the wall lengths, ceiling height and doorway widths. Mark the measurement endpoints in the scene. Give me a table in metres and annotated pictures so I can review the results.

Start with one area or question, review the result, then continue in the same conversation. The [first-measurement walkthrough](docs/first-measurement.md) shows a complete recorded roof measurement.

### 5. Review the result and reconstruct what you need

Inspect the marked endpoints, pictures and units. Ask the agent to correct a selection, inspect another angle or compare a proposed position with your supplied requirements.

If you need editable CAD, ask for the specific parts to reconstruct:

> Reconstruct the walls and door openings from this scan as editable CAD geometry. Match the existing surfaces, compare the reconstruction with the scan and show the differences. Identify any dimensions inferred from incomplete data.

You can stop at measurements and a report when that is all the task requires.

### 6. Prepare and download the deliverables

> Prepare a report using my template's sections. Include an overview, annotated views, a measurement table, the reference filenames and unresolved questions. Save the report and a CSV of the measurements under `outputs/`, and tell me which files are final.

Ask for PDF or an editable document when your agent has the tools to generate it; HTML or Markdown plus CSV also work. Open **Files → Outputs**, review the generated files and select **Download**. Use **Refresh files** if a newly saved result has not appeared yet.

To continue editing on another machine, use **File → Download CADground (.json)**. Send that file and open it with **File → Import scene JSON…**. It contains all editable CAD components and objects, including hidden ones. The original scan, chat, reference files and original imported STEP files are separate; imported models retain their embedded geometry.

For other applications, use **Geometry tools** to export **CAD only (.glb)**, **Scan + CAD (.glb)**, **STEP** or **STL**, with **Visible** or **All** geometry. CAD-only export works with streamed LAZ/COPC scans; combined GLB requires a resident GLB, PLY or PCD source. Mark region can select and highlight points, mesh faces or whole CAD components, and assigning a region to an object lets you hide/show that original scan part. See [scan selections and export](docs/scan-selections.md). STEP transfers reconstructed or imported CAD geometry. Check scale and orientation in the receiving application. Keep the original scan and reference files alongside the deliverables.

</details>

<details>
<summary>Example requests for your agent</summary>

| Task | Bring | Example request |
| --- | --- | --- |
| Room measurements and renovation | Room scan, existing floor plan | “Measure the walls and openings, compare them with this plan, and prepare a dimensioned top-down view and a CSV.” |
| Equipment placement | Roof or plant-room scan, equipment model or datasheet | “Place this unit in the proposed area, check the supplied service clearances, and show the gaps in annotated views.” |
| Roof inspection | Roof scan, inspection checklist, report template | “Inspect the visible roof surfaces and equipment, take pictures of the areas on my checklist, and prepare a report with measurements and observations.” |
| As-built versus design | Site scan, STEP or IFC design model | “Confirm the models are aligned, compare these components with the scan, and report their position and size differences.” |
| Scan-to-CAD reconstruction | Scan, target parts and required detail | “Reconstruct these walls, openings and columns, show how they fit the scan, and prepare STEP geometry and a report for review.” |

</details>

### Open a CAD model

Drop a STEP/STP, IFC, OBJ, STL, GLB or mesh PLY into the project launcher. For Revit, export the model as IFC. Select **Start with these files**. IFC objects retain their element IDs and properties. For STEP export, CADground uses the original STEP surfaces and solids with their placement. You can also add a scan to the same project.

## Connect your AI agent

Give your agent the repository URL and ask it to follow [AGENTS.md](AGENTS.md).

Built-in chat also supports Codex, Claude Code, Kimi Code, OpenCode and Hermes Agent. Codex installs with CADground; the other harnesses are optional, separate installations. [Local configuration](docs/local-development.md) · [Claude setup](#using-claude-special-treatment-included)

<details>
<summary>Configure an external agent through MCP</summary>

If its client supports stdio MCP, configure a server named `cadground`:

```json
{
  "mcpServers": {
    "cadground": {
      "command": "npx",
      "args": ["--yes", "cadground@latest", "mcp"]
    }
  }
}
```

With a global installation, use `"command": "cadground"` and `"args": ["mcp"]` instead. Keep the application running separately. See [package MCP setup](docs/npm-package.md#connect-an-external-agent) for Windows clients and custom data directories or ports.

For a source clone, use the absolute path to its MCP launcher:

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

Try asking *“Find my open CADground project, take a picture, and measure the distance between two visible scan points. Tell me which points you measured and the units.”* The client can call `list_workspaces` and `select_workspace` to choose the project.

</details>

### Using Claude: special treatment included

<details>
<summary>Install the optional Claude connector, sign in and troubleshoot</summary>

Since Anthropic loves to be treated differently, using Claude in CADground’s built-in chat requires a few additional setup steps. Think of it as the VIP entrance, except you assemble it yourself.

Claude’s runtime uses Anthropic’s own license terms, so we keep it outside CADground’s standard installation. Follow the steps below to install the optional Claude connector, authenticate, and select Claude in CADground.

After that, everything happens in CADground’s built-in chat, alongside your 3D scene. The installation ceremony is a one-time affair.

1. In the same OS environment and terminal where you run CADground, install the separately maintained [Claude ACP connector](https://github.com/agentclientprotocol/claude-agent-acp). The version below is the tested connector version:

   ```sh
   npm install --global @agentclientprotocol/claude-agent-acp@0.110.1
   claude-agent-acp --version
   ```

2. Sign in with your Claude subscription using the connector’s bundled CLI, and complete its browser login:

   ```sh
   claude-agent-acp --cli auth login
   claude-agent-acp --cli auth status
   ```

   An existing Claude Code login in the same environment can be reused. For API-based access, configure the connector’s supported provider credentials instead; for example, set `ANTHROPIC_API_KEY` in the terminal that starts CADground. Subscription access and API usage have their own provider terms and charges. CADground does not require both.

3. Restart CADground from that terminal, open a project, open **Chat**, and select **Claude Code**. Leave **Model → Automatic (recommended)** selected, then ask it to inspect or measure the scene. You can also choose Claude at startup:

   ```sh
   npx cadground@latest --provider claude

   # With a global installation:
   cadground --provider claude

   # From a source clone:
   npm start -- --provider claude
   ```

CADground speaks ACP to the external `claude-agent-acp` process, which connects to the scene through MCP. Neither the connector nor the Anthropic SDK is a CADground dependency. The separately installed connector brings its own Claude runtime and license terms. You do not need to install an Anthropic package inside the CADground repository.

**If CADground cannot find the connector:** run `claude-agent-acp --version` in the terminal that starts the server. Windows and WSL have separate installations and logins; install in the one running Node. Native Windows Claude also needs [Git for Windows](https://git-scm.com/downloads/win); set `CLAUDE_CODE_GIT_BASH_PATH` if its runtime cannot find Git Bash. For a desktop launcher with a different PATH, use `npm root --global` to locate the installed connector and set an absolute Node executable and script path in `.local/chat.json` (source clone) or `~/CADground/chat.json` (installed application):

```json
{
  "defaultProvider": "claude",
  "providers": {
    "claude": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/global/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js"]
    }
  }
}
```

On Windows, use forward-slash paths such as `C:/Program Files/nodejs/node.exe`. Restart the server after changing this file. If upgrading from the old bundled Claude integration, replace any `providers.claude.command` that points directly to `claude` with the ACP connector command (or remove it to use the default). Keep your project data and native Claude session directory: CADground retains its saved conversations and asks the connector to resume the existing session. If that native session has been deleted, the saved chat remains readable, but continuing requires a new conversation.

</details>

## Examples

| Example | Geometry | Availability |
| --- | --- | --- |
| Roof inspection | Textured mesh from a drone survey. Point view shows mesh vertices. | Included, 16.1 MB |
| Scaniverse room | 681,270 colored LiDAR points from an indoor scan | Included, 10.2 MB |
| Transmission tower 22 | 52,294,655 measured survey points plus an aligned textured mesh | Separate download, 346.7 MB |

For the tower, download [cadground-transmission-tower-22-v1.zip](https://github.com/flatlogic/cadground/releases/download/v0.1.0/cadground-transmission-tower-22-v1.zip) (the unchanged survey asset from 0.1.0). Its SHA-256 is `080d14d55a93015a0f9555e7c4b76164be88a97e78efb4d24a53ef0af6cf9348`. From the root of your clone, run `unzip -n /path/to/cadground-transmission-tower-22-v1.zip`. In PowerShell use `Expand-Archive -LiteralPath 'C:/Downloads/cadground-transmission-tower-22-v1.zip' -DestinationPath . -Force`. Select the tower in the same gallery. The archive contains prepared geometry, a conversion manifest and the Optelos notice. Loading it uses the included COPC data and requires no survey conversion.

For the npm application, extract the tower into `~/CADground/datasets/` instead, preserving the archive's `scenes/` subdirectory. See [package examples](docs/npm-package.md#examples-and-optional-processing).

## Development and licensing

Run `npm test` for the test suite, `npm run build` to type-check and build the frontend, and `npm run test:startup` to check local startup and MCP without model credentials. CI runs installation, build and startup checks on Linux, Windows and macOS; the full test suite runs on Linux. See the [local development guide](docs/local-development.md) for configurable ports, project storage, built-in AI and optional geometry tools. For fixes and suggestions, read [CONTRIBUTING.md](CONTRIBUTING.md). Release changes and upgrade instructions are in the [changelog](CHANGELOG.md).

Copyright 2026 Optelos and Flatlogic. CADground-owned source in this distribution is licensed under the GNU General Public License, version 3 only (`GPL-3.0-only`). The font, model catalog, dependencies and example datasets carry their own terms. [License](LICENSE) · [Copyright and project attribution](NOTICE) · [Third-party notices and scene credits](THIRD_PARTY_NOTICES.md)

You can use CADground for personal and commercial work. Your scans, measurements, CAD exports and reports do not become GPL merely through using CADground. When you distribute CADground or a covered derivative, you must comply with GPL-3.0, including providing recipients access to the corresponding source for the version you distribute. See [package source and redistribution](docs/npm-package.md#source-and-redistribution).
