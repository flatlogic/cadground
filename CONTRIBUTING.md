# Contributing to CADground

Use GitHub issues for bugs and feature requests. For a bug, include your operating system, Node version, reproduction steps and the relevant error output. Use a small redistributable sample when geometry is needed; keep credentials and private project data out of reports.

For code changes, follow [AGENTS.md](AGENTS.md), keep the change focused, and run `npm test`, `npm run build` and `npm run test:startup`. Open a pull request against `master` with the resulting behavior, a reproduction or example, and how it was checked. Changes to the viewer benefit from before/after screenshots using a redistributable sample. You can develop and test the complete local editor using this repository alone.

Maintainers apply accepted changes to the primary CADground source repository and publish them here through the tested export. A pull request is closed with the resulting public commit once its changes appear here. This keeps the local and hosted editor implementations together. Maintainers should not merge directly into this generated `master` branch before reconciling the primary source.

## What happens to your pull request

1. Review and discussion happen on your public pull request. Maintainers run the checks and review the behavior.
2. A maintainer applies the accepted change to the primary source and records the public PR URL and its authors in the [contribution record](docs/contributions.json). Use the author identity already published on the contributor's commits, including their GitHub noreply address when applicable.
3. The automatic export tests the selected source and publishes the change here. Its commit includes the public PR URL and `Co-authored-by` credit for every newly recorded author. Several accepted PRs can be included in one export without losing their credit.
4. The maintainer links the resulting public commit in the original PR and closes it as incorporated. GitHub may display **Closed** rather than **Merged** because the code arrived through the export; the linked commit is the implementation record.

The contribution record is append-only. A retry or later export does not repeat existing credit. Private commit messages and private repository links are not copied into public commits. You do not need access to the primary private repository.

The repository uses the GNU General Public License, version 3 only (`GPL-3.0-only`), for CADground-owned source. Original code contributions are submitted under that license. Preserve existing third-party notices and identify the source and terms of any third-party code or assets you add.
