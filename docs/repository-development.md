# Source development

This repository contains the shared CADground editor: browser UI, geometry, local Node server, MCP tools and harness connections. Clone it, run `npm ci`, then `npm start`. No Cloud account or private repository is required.

Maintainers develop the editor in the primary CADground source repository. An automated export selects application source, tests, public documentation and the approved examples. It builds and tests that exact selection before updating this repository's `master` branch. Private projects, operations files and private Git history stay outside this repository.

This repository runs installation, build and local startup/MCP checks on Linux, Windows and macOS on updates and pull requests, plus the full test suite on Linux. Public contributions are reviewed, incorporated into the primary source, then published through the same export. Public PR links and author credits are recorded in [contributions.json](contributions.json) and included in the resulting export commit. See [CONTRIBUTING.md](../CONTRIBUTING.md).

When maintaining the export, update shared code and the public documentation inputs in the primary source. The publishing workflow stops if this repository contains commits that have not been incorporated; it never force-pushes `master`. Cloud releases are independent of this publication process.

Deployments can provide a different example catalog and dataset directory through the [custom example settings](local-development.md#custom-examples). Normal local startup uses the included catalog.
