# Changelog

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
