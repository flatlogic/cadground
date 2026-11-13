# Graphics troubleshooting

Use this guide if CADground displays:

> CADground could not open this project
>
> Error creating WebGL context.

The browser could not initialize the 3D renderer. CADground needs **WebGL2** in
the browser displaying the scene. The project launcher can load without it, so a
working start page does not prove that 3D graphics are available. This error alone
does not establish that the scan is damaged; keep the project files while checking
the browser.

CADground cannot enable WebGL2 or change browser launch settings from a webpage.

## Which computer needs graphics support?

| How you open CADground | Where the 3D scene is rendered |
| --- | --- |
| Browser and Node.js server on your computer | Your computer's browser |
| Browser inside a VM, VNC/noVNC or remote desktop | The remote machine's browser; the desktop connection streams its screen |
| Server on a remote machine, application opened directly in your local browser | Your computer's browser; project files and the server remain remote |

The Node.js server does not need a GPU for the normal local editor. The browser
needs a working WebGL2 renderer, supplied by a compatible GPU or software running
on the CPU. A GPU in the computer viewing a remote desktop does not provide one
to the browser inside that desktop.

## First checks on a desktop or laptop

1. If using a browser embedded in another application, open the same complete
   CADground project URL in a regular browser on that machine. Keep the CADground
   server running.
2. Open the [WebGL2 test](https://get.webgl.org/webgl2/) in that same browser.
   A spinning cube confirms basic WebGL2 rendering. If the test fails too,
   troubleshoot the browser's graphics support first.
3. In Chrome, open **Settings → System**, enable **Use graphics acceleration when
   available**, and relaunch. Edge has the equivalent setting in its System
   settings. [Google's instructions](https://support.google.com/meet/answer/10058482?hl=en)
4. Update the browser and graphics driver using your operating system or device
   manufacturer's update tools. Save work and restart the browser; close unused
   3D tabs if it has been running many graphics applications.
5. Retry the included **Roof inspection** scene. If the WebGL2 test works but
   CADground still fails, collect the information below rather than reinstalling
   the project. [Mozilla's graphics troubleshooting](https://support.mozilla.org/en-US/kb/upgrade-graphics-drivers-use-hardware-acceleration)

## Read the browser's graphics report

In Chrome, type `chrome://gpu` in the address bar; in Edge, use `edge://gpu`.
Check **WebGL2** under **Graphics Feature Status**, the renderer information and
**Problems Detected**. In Firefox, use the **Graphics** section of `about:support`.

**Hardware accelerated** indicates a GPU path. **Software only** can still work,
but uses the CPU and may be slower. **Disabled** or **unavailable** means that
browser configuration cannot currently provide the required graphics. A successful
small WebGL2 test does not guarantee enough resources for every CADground scene.

## Virtual machines and remote desktops

If the VM exposes a compatible GPU, enable graphics acceleration in the browser
and check its graphics report as above. Otherwise, choose one of these routes.

### Run a separate Chrome window with software rendering

For a Linux desktop with Chrome installed, keep CADground running and launch this
from a terminal **inside the remote desktop**, as your normal desktop user:

```sh
google-chrome \
  --user-data-dir="$HOME/.cache/cadground-webgl" \
  --use-gl=angle \
  --use-angle=swiftshader \
  --enable-unsafe-swiftshader \
  "http://127.0.0.1:5173/"
```

Use `chromium` instead of `google-chrome` if that is the installed executable.
Adjust the URL for your configured port. The separate profile makes Chrome start
with these flags instead of handing the URL to an existing browser process.
Projects remain in CADground's data directory. Close this profile's windows before
relaunching it with different flags.

SwiftShader renders on the CPU. Chromium's automatic software fallback has been
deprecated, so it may require this explicit configuration. This opt-in lowers
Chromium's WebGL security guarantees; keep this profile dedicated to local
CADground use. See the [Chromium SwiftShader documentation](https://chromium.googlesource.com/chromium/src/+/main/docs/gpu/swiftshader.md).

In the new window, check `chrome://version` for the launch flags and `chrome://gpu`
for the renderer, then retry **Roof inspection**. Software rendering can be slow
on large scans. This command configures that Chrome window; it does not change an
embedded browser inside another application. If browser launch settings are managed
by the VM provider, send these requirements to the provider.

### Keep CADground on the VM and use your local browser

If you have SSH access, run this on **your own computer**, replacing `user@vm-host`
with your VM's SSH address:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:5173:127.0.0.1:5173 user@vm-host
```

Keep the tunnel and CADground running, then open **http://127.0.0.1:5173/** in your
local browser. Port 5173 must be free locally; replace both port numbers if
CADground uses a different UI port. The normal source and package servers proxy
their browser HTTP and WebSocket connections through this UI port.

Your browser now renders the scene locally while the project files and agent
processes stay on the VM. A provider's authenticated application port forwarding
can serve the same purpose if it supports WebSockets. Its application URL is
different from the VNC desktop URL.

## If it still fails

Include these details in a [GitHub issue](https://github.com/flatlogic/cadground/issues):

- CADground version or Git commit, browser version and operating system.
- Whether the browser runs locally, inside an application, or in a remote desktop.
- The WebGL2 test result, WebGL2 status, renderer and relevant **Problems Detected**
  entries from the graphics report.
- The exact error from the browser's developer console and whether **Roof
  inspection** fails too. Report the relevant graphics details without passwords,
  access tokens or private project data.

`npm run test:startup` checks startup and MCP connectivity; it does not verify
WebGL in your interactive browser. A browser window displaying the 3D scene is
still needed for local agent navigation, pictures and measurements.

[Back to the README](../README.md#run-it-locally)
