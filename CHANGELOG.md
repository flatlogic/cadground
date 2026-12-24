# Changelog

## 0.5.0 — 2026-12-24

- Use Scan to show the point cloud, textured mesh or both. Toggle the reconstructed geometry with Model.
- Select Heatmap to measure distances from the scan to the model. The default tolerance is 30 mm. Adjust it, inspect local deviations or isolate areas outside tolerance.
- See the sample size, scope, coverage, median and 95th percentile. The heatmap colours newly loaded points as you move while the statistics stay fixed for the same analysis.
- Choose Advanced → On model to inspect local surface support. Sparse or occluded scans can leave correct surfaces unsupported.
- Keep layer visibility in sync across the editor, MCP commands and pictures. Recalculate after model changes.
- Update the drone visual to the Delta model.

Run `npx cadground@latest`, or update a global installation with `npm install --global cadground@latest`. Existing projects remain in `~/CADground/projects`.

## 0.4.1 — 2026-12-17

- Show object and component names when hovering over CAD geometry. Respect hidden and clipped geometry, and hide tooltips during dragging or navigation.
- Export editable CAD in CADground's native format without requiring the source scan. Keep GLB export available for CAD-only projects and scenes with progressive point clouds.
- Preserve each chat message's timestamp when reopening a conversation.
- Open chat when a project starts and add a clickable “Reconstruct to CAD” request.
- Prefer GPT-6.3-Astra for automatic local Codex model selection when available. Keep manually selected models.
- Add the scan-to-CAD animation to the README.

Run `npx cadground@latest`, or update a global installation with `npm install --global cadground@latest`. Existing projects remain in `~/CADground/projects`.

## 0.4.0 — 2026-12-14

- Position CADground as an open-source 3D agent harness for real-world scans. Update npm metadata and the README, lead with `npx cadground@latest`, and explain the observe → navigate → measure → construct → inspect → refine loop.
- Keep agent clarifications in persistent question cards with choices, custom answers and Skip. Agents can continue independent work; answers reach the same Codex, Claude Code, Kimi Code, OpenCode or Hermes Agent conversation. Restore questions after refresh and retain failed answers for retry.
- Update the bundled model catalog and Codex runtime while retaining earlier model choices.

Run `npx cadground@latest`, or update a global installation with `npm install --global cadground@latest`. Existing projects remain in `~/CADground/projects`. Source users can pull, run `npm ci`, and restart.

## 0.3.0 — 2026-12-02

- Mark and highlight source points, mesh faces and whole CAD components, including mesh-only projects. Assign exact scan selections to objects for reversible hide/show, exclude exact geometry from fitting, and export retained textured source plus CAD as GLB. See [scan selections and export](docs/scan-selections.md) for UI/MCP usage and export scope compatibility.
- Reject overlapping point/face ownership atomically using source topology, including region edits and saved scenes. Preserve object and ancestor colour overrides in exported CAD materials while retaining original scan textures.
- Keep Claude in built-in chat through the shared ACP client, with a separately installed `claude-agent-acp` connector. Remove the Anthropic SDK and its platform runtimes from CADground's dependencies and application package. Follow the [README setup steps](README.md#using-claude-special-treatment-included) before using Claude after this update; saved project conversations are retained.
- License CADground-owned source under the GNU General Public License, version 3 only (`GPL-3.0-only`). Update the source and application package metadata, README badge, notices and contribution terms together.
- Preserve Optelos and Flatlogic attribution and the separate licenses of dependencies, fonts, model catalogs and example datasets.
- Document how recipients of the built application can obtain its corresponding source. Personal and commercial use remain allowed; user scans and generated outputs do not become GPL merely through using CADground.

The license change applies to this version. Earlier internally distributed versions retain their original license terms. Existing release tags and archives are unchanged. Version 0.3.0 was the first public npm release.

## 0.2.1 — 2026-11-10

- Start local chat with Automatic model selection and a proper dropdown populated by the selected harness. Replace unavailable saved selections and keep custom model IDs as an advanced option.
- Select Codex's available configured/recommended default instead of sending an unsupported name from local configuration. Retry one model-access rejection before the agent produces output or uses a tool, and show the replacement model.
- Preserve manual choices and provider errors; never retry authentication failures, network failures or work that has already started.
- Add regression coverage for stale defaults, paginated model lists, early provider failures, retry limits and switching back to Automatic.

Source users can pull and restart. Package users can install `cadground-0.2.1.tgz` over the previous version. Existing projects are preserved.

## 0.2.0 — release preparation

- Add README badges for licensing, releases, automated checks, Node.js, MCP and the agent skill.
- Build an installable npm application with `cadground` and `cadground mcp` commands, a built frontend and JavaScript backend. Source clone startup remains supported.
- Keep package projects, configuration, datasets and processing outputs under `~/CADground/`, with a configurable data directory independent of the installation.
- Resolve native Codex/Claude executables and MCP entry points from installed dependencies, including npm's hoisted layout. Preserve the selected harness when serving the built UI.
- Include the roof and room examples, CAD/PDF WebAssembly assets, fonts, instructions and required notices. Keep the large tower survey as an optional download.
- Test the installed archive on Linux, Windows and macOS. Versioned releases build one archive, test it on all three systems and attach it to the release. Public npm publishing remains disabled until the repository launch and npm ownership/trusted publisher are configured.

### Upgrade and internal testing

Source users can stop the server, run `git pull --ff-only` and `npm ci`, then restart with `npm start`. Existing `.local/projects/` are unchanged. Package users can install the prepared tarball and run `cadground`; see [package setup](docs/npm-package.md) for commands, MCP and reusing a source clone's existing projects. The package does not automatically move or copy existing project data.

## 0.1.1 — 2026-11-09

- Explain what agents can do in CADground: inspect scans from different viewpoints, take pictures, measure source geometry and reconstruct CAD.
- Add a real roof-inspection demonstration and a first-measurement walkthrough with a saved result and setup troubleshooting.
- Compare local open-source use with CADground Cloud, including project storage, model access and maintenance.
- Check Node.js 24 installation, build, local startup and stdio MCP on Linux, Windows and macOS. Keep the full test suite on Linux.
- Preserve accepted public PR links and contributor credit through automatic exports, including several contributions in one export.
- Include the Optelos and Flatlogic copyright notice and joint-project credit added after 0.1.0. The Apache 2.0 license is unchanged.

### Upgrade from 0.1.0

Stop the local server. From your existing clone, run `git pull --ff-only`, `npm ci`, then `npm start`. Keep `.local/projects/`; no project-data migration is required. If you have source edits, preserve and reconcile them before pulling. The optional Transmission tower 22 archive is unchanged and does not need to be downloaded again.

### Downloads

GitHub's source archives contain the tagged editor source, roof example and room example. The optional survey archive remains attached to [0.1.0](https://github.com/flatlogic/cadground/releases/tag/v0.1.0):

- File: `cadground-transmission-tower-22-v1.zip`
- Size: 346,743,560 bytes
- SHA-256: `080d14d55a93015a0f9555e7c4b76164be88a97e78efb4d24a53ef0af6cf9348`

The archive works with 0.1.1. Keeping the same asset avoids another download of identical survey data. See the README for extraction instructions and dataset notices.

## 0.1.0

Initial standalone source distribution: local editor, stdio MCP, connections for Codex, Claude Code, Kimi Code, OpenCode and Hermes Agent, two included scans, and the optional transmission-tower survey download.
