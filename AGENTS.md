# Working with CADground

Use the existing checkout and branch. Get the user's explicit approval before creating an additional branch, worktree, clone or project copy. Maintainers publish this repository through an automated export from the primary CADground source; read [CONTRIBUTING.md](CONTRIBUTING.md) before integrating changes.

Always pull first, before starting any task: run `git pull --ff-only` on the existing default branch. When the sibling `cadground-cloud/scripts/release.py` is available, use `python3 ../cadground-cloud/scripts/release.py sync` instead to pull all three CADground repositories and verify that uncommitted work is preserved. Resolve conflicts in place; never reset, stash, switch branches or create a project copy to bypass a failed pull.

Use Node.js 24 and npm. From the root of the clone, run `npm ci` then `npm start`. Read the [README](README.md) for local URLs, storage and the optional tower. Open the browser, choose the roof or room, and keep its project tab open. The local editor works before a model provider is configured.

For an installed npm application package, run `cadground` instead; connect MCP with `cadground mcp`. Its data defaults to `~/CADground/`, outside the installation and npm cache. Use the same data directory and ports for both commands. See [package installation](docs/npm-package.md) for tarball installation and clients that need an absolute Node executable path. Develop source changes in a source checkout, not in an installed package.

Before using a CADground MCP tool, read the complete [CADground skill](.agents/skills/cadground/SKILL.md). The server also supplies it through `get_cadground_skill`. Keep the measurement and reconstruction guidance in [llms-read-this.md](llms-read-this.md).

Connect the client to `node /absolute/path/to/cadground/scripts/mcp.mjs` over stdio. Use `list_workspaces`, choose the project from the browser URL with `select_workspace`, then confirm it with `get_current_workspace`. Verify that the browser is connected and the scene contains geometry. For a first measurement, take a picture, select two visible source points and pass their picture anchors to `measure`. Report the endpoints and distance in metres. Save any requested outputs in the active project.

Use `src/` for application code, `scripts/` for local tooling and `tests/` for integration fixtures. Keep source changes small, use SCSS for styling, preserve existing projects and surface failures with their cause. Run the relevant tests and `npm run build` after code changes. Local projects, downloaded survey binaries and agent settings belong outside Git.
