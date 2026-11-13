# The npm application package

CADground's package contains the built browser application, local Node.js server,
stdio MCP server, agent skill and two small example scans. Node.js 24 or newer is
required. You do not need Git, TypeScript, Vite or a CADground Cloud account to run
the installed application. Your chosen AI harness still needs its own model access.

## Install and start

The npm registry release is being prepared. Download the tested `.tgz` package
from [GitHub releases](https://github.com/flatlogic/cadground/releases).
You can also unzip the `npm-package` artifact from a successful
[package check](https://github.com/flatlogic/cadground/actions/workflows/editor.yml)
or build the tarball from a source clone with `npm ci` and `npm run package`. Run:

```sh
npm install --global /absolute/path/to/cadground-0.2.1.tgz
cadground
```

On Windows, use a path such as `C:/Downloads/cadground-0.2.1.tgz`.
The command opens http://127.0.0.1:5173/ in your browser. Keep the browser open for
scene operations and use Ctrl+C in the terminal to stop the server.

The browser needs working WebGL2. If the launcher opens but a scene fails with
“Error creating WebGL context”, follow [graphics troubleshooting](graphics-troubleshooting.md)
for browser settings, virtual machines and software rendering.

After the package is published to npm, the intended quick start is
`npx cadground@latest`. A permanent installation will use
`npm install --global cadground`, followed by `cadground`.
These registry commands are not available until publication is announced.

## Projects and configuration

By default the package stores these files in `CADground` under your home directory:

| Path | Contents |
| --- | --- |
| `projects/` | Projects, imported files, scene state, chat history and project outputs |
| `chat.json` | Local harness configuration; initially an empty object |
| `datasets/` | Optional downloaded example datasets |
| `artifacts/` | Additional processing outputs |
| `.venv/`, `build/` | Optional reconstruction tools installed explicitly |

Use `cadground --data-dir "/path/to/my CADground data"` to choose another location,
or set `CADGROUND_DATA_DIR`. The package directory and npm cache hold application
files, not your projects. Reinstalling or upgrading the package preserves the data
folder. Back up that folder normally.

The source clone keeps its existing `.local/projects/` default. To reuse its
projects with the package, stop the source server and set `CADGROUND_LOCAL_PROJECTS`
to the absolute path to that existing directory. No automatic migration or project
copy is performed. See [local configuration](local-development.md) for `chat.json`
and harness-specific settings.

Use `--provider codex`, `claude`, `kimi`, `opencode` or `hermes` to choose the initial
harness. A selection already saved in your browser takes precedence. Run
`cadground login --provider codex` or `cadground login --provider claude` for those
providers; configure the other harnesses using their own CLI and `chat.json`.

`--port 5200` sets the browser port and defaults the backend to 5201. Override the
backend with `--hub-port`. Both listen on the local computer. `--no-open` suppresses
automatic browser opening. `cadground --help` lists the commands.

## Connect an external agent

Start the application, then configure your client's stdio MCP server:

```json
{
  "mcpServers": {
    "cadground": {
      "command": "cadground",
      "args": ["mcp"]
    }
  }
}
```

If your graphical client cannot find the globally installed command, use its
absolute path. For clients that cannot execute Windows `.cmd` launchers, run the
Node executable with the absolute path to `cadground/src/local/cli.js`, followed by
`mcp`. `npm root --global` prints the parent directory containing `cadground`.
Use the same `--data-dir`, `--port` and `--hub-port` values for the app and MCP.
The MCP command works from any current directory and communicates only through
stdio; leave the application running separately. Read the CADground skill before
performing scene operations.

## Examples and optional processing

Roof inspection and Scaniverse room are included. The optional tower archive and
its checksum are described in the [README](../README.md#examples). Extract it into
your data folder's `datasets/` directory, preserving its `scenes/` subdirectory.

Mesh and point-cloud viewing, navigation, measurements and ordinary editing work
without Python. For optional Python reconstruction, run `cadground setup-poisson`.
For the additional reconstruction algorithms and PolyFit worker, use
`cadground setup-reconstruction`; its compiler and system-library requirements are
the same as the source installation. These tools are installed in your data folder.
PolyFit compilation currently requires Linux/WSL and the documented CGAL, Eigen and
GLPK dependencies. It is not part of the ordinary npm installation.

## Build and release

In the source repository, `npm run package` writes the application to `dist/npm/`
and the installable archive to `dist/cadground-VERSION.tgz`. It does not publish.
`npm run test:package` installs that archive and checks the real application and
MCP in a directory with spaces. The generated manifest declares the `cadground`
command and production dependencies; the source repository remains `private: true`.

The source export and package use only the approved public gallery and assets.
The release workflow builds one archive, tests that same archive on Linux, Windows
and macOS, and attaches it to the GitHub release. npm publishing runs only for a
public repository with its `NPM_PUBLISH_ENABLED` variable set to `true`. Keep that
variable unset while the repository and launch remain private.

Before enabling publication, the maintainer must establish ownership of the npm
package and configure its trusted publisher for organization `flatlogic`, repository
`cadground`, workflow `npm-release.yml`, environment `npm`. The first publication
may require an authenticated maintainer to publish the already-tested archive.
Never publish the private source checkout directly. Subsequent releases publish
the verified tarball through GitHub Actions using npm trusted publishing.
