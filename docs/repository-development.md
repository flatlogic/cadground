# Shared editor development

This repository owns the shared CADground editor: browser UI, geometry, local Node server, MCP tools and harness connections. Clone it, run `npm ci`, then `npm start`. No Cloud account or Cloud checkout is required.

Work on the existing default branch, `master`. Do not create another branch, worktree or project copy without the maintainer's explicit approval. Keep local projects and credentials outside Git.

Every push to `master` runs the build and test suite. Only a passing current revision advances the `tested-editor` tag. Downstream deployments can consume that revision through ordinary Git merges and rerun their own checks before adopting it. Tags identify revisions; they do not create extra development branches.

Shared fixes belong here first. Downstream configuration and privately licensed extra datasets belong in the downstream repository or deployment storage. Use the [custom example settings](local-development.md#custom-examples) instead of changing the shared source for a different gallery.

This is a preparation repository. Public launch, releases and dataset download hosting are separate steps.
