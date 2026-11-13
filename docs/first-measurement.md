# Your first measurement

Use the included **Roof inspection** scan to let an agent inspect the roof, measure two visible source points and save the result. This exercises the same tools used for larger inspection and reconstruction tasks.

## 1. Start CADground and open the scan

Install Git and Node.js 24, then run the [README installation commands](../README.md#run-it-locally). Open http://127.0.0.1:5173/ in a WebGL2-capable browser.

Enter **First roof measurement** as the project name, select the **Roof inspection** thumbnail and click **Use this demo**. Wait for the roof to appear and the **MCP ready** indicator. You should see a textured roof with chimneys; the scene has 112,952 analysis vertices and 187,699 mesh faces. The Points toggle shows mesh vertices for this example, rather than a separate LiDAR survey. Use **Scaniverse room** when you want an example with measured LiDAR points.

Keep the browser tab open. Note the `workspace` value in its URL; CADground calls the project ID a workspace ID in its MCP interface.

## 2. Connect an agent

Open CADground's **Chat** panel with a configured Codex, Claude Code, Kimi Code, OpenCode or Hermes Agent harness. Follow [built-in chat setup](local-development.md#built-in-chat) first. Keep Chat beside the 3D workspace and turn on **Drone POV** to follow the agent's camera. The README recording uses built-in Chat with Codex. The local editor and scans work before any harness login.

For an external MCP-capable agent, use the [stdio configuration in the README](../README.md#connect-your-ai-agent). The command is `node` and its argument is the absolute path to `scripts/mcp.mjs`. Restart or reconnect the client's MCP server after changing its configuration.

The agent should read `AGENTS.md` and the complete CADground skill, call `list_workspaces`, select your project with `select_workspace`, and confirm it with `get_current_workspace`. It should see the roof scene and a connected browser. These calls require no model-provider credentials on the CADground server; your chosen agent handles its own model access.

## 3. Ask for a measurement

Give your agent this request in Chat:

> Fly around this roof with your virtual drone, take a picture, and measure between the two visible ends of the ridge. Mark the endpoints and tell me the distance in metres. Keep Drone POV on so I can follow you. Save the picture and measurement report. Keep your replies short and use relative filenames.

After the result, the recording follows up with:

> Show the measured A–B span as a bright visual guide in the 3D workspace too, using those exact endpoints. Keep it separate from the roof scan.

The agent can frame the source using its bounds from `get_scene_state`, then use `move_camera`, `look_at` and `take_picture`. `take_picture` returns a picture ID; `measure` resolves each selected pixel to a source vertex and calculates the distance from those coordinates. The agent should inspect the picture before selecting endpoints. Ask it to show **Drone POV** if you want to follow its camera in the browser.

For example, this is the shape of a measurement call; use the picture ID and pixels from your agent's actual capture:

```json
{
  "anchors": [
    { "picture_id": "YOUR_CAPTURE_ID", "pixel": [334, 412] },
    { "picture_id": "YOUR_CAPTURE_ID", "pixel": [877, 274] }
  ]
}
```

## 4. Review and save the result

Our recorded example used those pixels in a 1280 × 720 capture. It resolved points **45258** and **91906** and measured **19.608784 m**, displayed in Chat as **19.61 m**, with **19.505425 m** horizontal separation and **+2.010677 m** height difference from A to B. This is the straight-line distance between the two selected scan vertices near the visible ridge ends. Choosing different points or a different camera view produces a different measurement.

The included [reference result](examples/first-measurement.json) contains the exact coordinates and measurement. The [reference picture](media/measurement-view.png) shows the capture used for those pixels. These files let you inspect the example without a model account.

The recorded agent saved `ridge-picture.png`, `ridge-marked.svg`, `ridge-report.txt` and `ridge-measurement.json` in the project's `outputs/analysis/` folder. In a normal installation, that is `.local/projects/<project-id>/project/outputs/analysis/` in your clone. Ask for the source name, endpoint point IDs, coordinates, units and picture reference in the report. An MCP client without a filesystem tool can return the report and JSON in its response for you to save there.

In CADground, open **Files**, select **Outputs**, open **analysis**, then select the report. Click **Refresh files** if the agent just created it. The preview shows the result; **Download** saves a copy outside the project. You can also open the files directly on disk.

The bright A–B guide marks the measured span as a separate object beside the roof scan. After a reconstruction or CAD import, the **Geometry tools** export controls can download STEP, STL or CADground JSON.

Stop the server with Ctrl+C. Run `npm start` again and choose the saved project from **Your projects** to continue. Keep `.local/projects/` when updating the source.

## Setup problems

| What you see | What to check |
| --- | --- |
| Install or startup fails on an older Node version | Run `node --version`; use Node.js 24, then run `npm ci` again. Keep development dependencies installed. |
| The local URL is unavailable, or the port is occupied | Keep `npm start` running and read its error output. Use the [port settings](local-development.md) if 5173 or 5174 is already used. |
| The launcher loads, but opening a scene says “Error creating WebGL context” | Check WebGL2 in the browser displaying the scene. Follow [graphics troubleshooting](graphics-troubleshooting.md), including the VM and remote-desktop instructions. |
| The agent cannot start its MCP server | Use absolute paths for `scripts/mcp.mjs` and, if needed, the Node 24 executable. On Windows, use `C:/...` or escaped backslashes in JSON. Run the server in the same OS environment as CADground. |
| The agent sees another project or no connected browser | Open the editor tab; select the exact project ID from its URL. Match the hub port and project-directory settings between the editor and the MCP process. |
| The picture is empty although the browser shows the roof | The agent camera and overview camera are independent. Ask the agent to frame the source bounds or inspect `get_user_viewpoint` before taking another picture. |
| Built-in chat fails to log in or start a harness | Verify that harness's own installation and provider configuration. See [built-in chat](local-development.md#built-in-chat); opening the scan does not require a login. |
| The report is missing in Files | Check the selected project, save under its `outputs/analysis/` directory, and refresh the file list. |

`npm run test:startup` checks the local HTTP server and MCP connection without starting a model session. A successful check confirms those connections; inspect browser rendering and your selected harness separately.

Roof scan by Mario Lyubenov (theFlyingAnt), CC BY 4.0. The screenshots, demonstration and measurement use that scan; see its [attribution and license](../scenes/25_public_scans/drone-roof-inspection/LICENSE.txt).
