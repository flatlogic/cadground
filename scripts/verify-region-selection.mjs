import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createServer } from "vite";

const artifacts = resolve(
  process.env.CADGROUND_SELECTION_ARTIFACTS ?? ".local/selection-validation",
);
await mkdir(artifacts, { recursive: true });
const server = await createServer({
  server: { host: "127.0.0.1", port: 5189, strictPort: true, open: false },
  plugins: [
    {
      name: "region-verification-page",
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== "/selection-verification.html") return next();
          response.setHeader("Content-Type", "text/html");
          response.end('<html><body><div id="app"></div></body></html>');
        });
      },
    },
  ],
});
await server.listen();
const origin = server.resolvedUrls.local[0];
const browser = await chromium.launch({
  headless: true,
  args: ["--no-sandbox", "--enable-unsafe-swiftshader"],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("console", (message) => {
  if (message.type() === "error") errors.push(message.text());
});
try {
  await page.goto(`${origin}selection-verification.html`);
  const setup = await page.evaluate(async () => {
    await import("/src/design-system/foundation.scss");
    await import("/src/styles.scss");
    const { CadgroundEngine } = await import("/src/core/CadgroundEngine.ts");
    const { CadgroundApp } = await import("/src/ui/CadgroundApp.ts");
    const { regionMembershipCounts } = await import(
      "/src/geometry/regionMembership.ts"
    );
    const engine = new CadgroundEngine();
    const app = new CadgroundApp(document.querySelector("#app"), engine, {
      workspaceId: "selection-verification",
    });
    const viewer = app.viewer;
    const three = {
      BufferGeometry: viewer.sourceAnalysisGeometry.constructor,
      Float32BufferAttribute:
        viewer.sourceAnalysisGeometry.getAttribute("position").constructor,
    };
    viewer.clearPointCloud();
    viewer.setSourceMesh(undefined);
    engine.restore(new CadgroundEngine().snapshot());
    const volume = {
      kind: "obb",
      center: [0, 0, 0],
      axes: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      halfExtents: [5, 5, 5],
    };
    app.pointCloud = {
      name: "Mesh-only fixture",
      pointCount: 0,
      centroid: [0, 0, 0],
      volume,
    };
    app.sceneSource = { kind: "model", id: "fixture.glb", name: "fixture.glb" };
    const rear = engine.addMesh(
      [
        [-4, -4, 0],
        [4, -4, 0],
        [0, 4, 0],
      ],
      [[0, 1, 2]],
      "Rear mesh",
    );
    const front = engine.addMesh(
      [
        [-4, -4, 1],
        [4, -4, 1],
        [0, 4, 1],
      ],
      [[0, 1, 2]],
      "Front mesh",
    );
    engine.setVisibility({ pointCloud: false, sourceMesh: false, cad: true });
    viewer.mainCamera.up.set(0, 1, 0);
    viewer.mainCamera.position.set(0, 0, 10);
    viewer.controls.target.set(0, 0, 0);
    viewer.mainCamera.lookAt(0, 0, 0);
    viewer.controls.update();
    viewer.resize();
    window.fixture = {
      app,
      viewer,
      engine,
      three,
      front,
      rear,
      volume,
      regionMembershipCounts,
    };
    return { front: front.id, rear: rear.id };
  });
  await page.waitForTimeout(200);
  const marked = await page.evaluate(() => {
    const { app, viewer, engine, front, rear } = window.fixture;
    const rect = document.querySelector("#main-canvas").getBoundingClientRect();
    const x = rect.left + rect.width / 2,
      y = rect.top + rect.height / 2;
    const visible = viewer.pickViewportRegion(x, y, 8, {
      points: false,
      faces: true,
      components: true,
      through: false,
    });
    const through = viewer.pickViewportRegion(x, y, 8, {
      points: false,
      faces: true,
      components: true,
      through: true,
    });
    app.startRegionBrushDraft();
    app.regionBrushDraft.name = "Mesh-only mark";
    app.startRegionBrushStroke(
      new PointerEvent("pointerdown", {
        pointerId: 1,
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
    app.finishRegionBrushStroke();
    const live = app.regionBrushDraft.hits.size;
    const highlight = viewer.regionSelectionHighlight.children.length;
    app.undoRegionBrushStroke();
    const undone = app.regionBrushDraft.hits.size;
    app.startRegionBrushStroke(
      new PointerEvent("pointerdown", {
        pointerId: 2,
        button: 0,
        clientX: x,
        clientY: y,
      }),
    );
    app.finishRegionBrushStroke();
    app.finishRegionBrushDraft();
    const saved = engine.snapshot().regions.at(-1);
    engine.restore(engine.snapshot());
    return {
      visible,
      through,
      live,
      highlight,
      undone,
      saved,
      savedHighlight: viewer.regionSelectionHighlight.children.length,
      visibility: engine.snapshot().visibility,
    };
  });
  assert.deepEqual(marked.visible, [
    { kind: "mesh-face", meshId: setup.front, id: 0 },
  ]);
  assert.deepEqual(
    new Set(marked.through.map((hit) => hit.meshId)),
    new Set([setup.front, setup.rear]),
  );
  assert.equal(marked.live, 1);
  assert.equal(marked.undone, 0);
  assert.ok(marked.highlight > 0);
  assert.ok(marked.savedHighlight > 0);
  assert.equal(marked.saved.sourcePointCount, 0);
  assert.equal(marked.visibility.pointCloud, false);
  await page.screenshot({
    path: resolve(artifacts, "mesh-only-highlight.png"),
  });
  const components = await page.evaluate(() => {
    const { viewer, engine, app, front, rear, volume } = window.fixture;
    const rect = document.querySelector("#main-canvas").getBoundingClientRect(),
      x = rect.left + rect.width / 2,
      y = rect.top + rect.height / 2;
    const whole = viewer.pickViewportRegion(x, y, 8, {
      points: false,
      faces: false,
      components: true,
      through: true,
    });
    const membership = viewer.regionMembershipFromHits(
      whole,
      "model:fixture.glb",
    );
    viewer.setRegionDraftMembership(membership);
    const highlighted = viewer.regionSelectionHighlight.children.length;
    const region = engine.snapshot().regions[0];
    app.createSceneObjectFromRegions({
      id: "front-owner",
      name: "Front owner",
      class: "fixture",
      visibility: "clear",
      evidence: "observed",
      confidence: 1,
      representation: "source-topology",
      surfacePolicy: "not-applicable",
      validationRule: "Preserve",
      relationships: [],
      status: "planned",
      componentIds: [],
      sourceRegionIds: [region.id],
      visible: false,
      color: "#ffffff",
    });
    const afterHide = viewer.pickViewportRegion(x, y, 8, {
      points: false,
      faces: true,
      components: true,
      through: true,
    });
    engine.updateObject("front-owner", { visible: true });
    const restored = viewer.pickViewportRegion(x, y, 8, {
      points: false,
      faces: true,
      components: true,
      through: false,
    });
    // A filtered-out foreground mesh must still occlude source points.
    const geometry = new window.fixture.three.BufferGeometry();
    geometry.setAttribute(
      "position",
      new window.fixture.three.Float32BufferAttribute([0, 0, 0, 0, 0, 2], 3),
    );
    viewer.setPointCloud(geometry);
    app.pointCloud = { ...app.pointCloud, pointCount: 2 };
    engine.setVisibility({ pointCloud: true });
    viewer.mainCamera.up.set(0, 1, 0);
    viewer.mainCamera.position.set(0, 0, 10);
    viewer.controls.target.set(0, 0, 0);
    viewer.mainCamera.lookAt(0, 0, 0);
    viewer.controls.update();
    const points = viewer.pickViewportRegion(x, y, 16, {
      points: true,
      faces: false,
      components: false,
      through: false,
    });
    const allPoints = viewer.pickViewportRegion(x, y, 16, {
      points: true,
      faces: false,
      components: false,
      through: true,
    });
    const picturePoints = viewer.pickViewportPointsInCircle(x, y, 16);
    const mixed = viewer.pickViewportRegion(x, y, 16, {
      points: true,
      faces: true,
      components: true,
      through: true,
    });
    const mixedMembership = viewer.regionMembershipFromHits(
      mixed,
      "model:fixture.glb",
    );
    const mixedCounts = window.fixture.regionMembershipCounts(mixedMembership);
    viewer.setRegionDraftMembership(mixedMembership);
    const mixedHighlights = viewer.regionSelectionHighlight.children.length;
    viewer.setRegionDraftMembership(undefined);
    return {
      whole,
      highlighted,
      afterHide,
      restored,
      points,
      allPoints,
      picturePoints,
      mixedCounts,
      mixedHighlights,
    };
  });
  assert.deepEqual(
    new Set(components.whole.map((hit) => hit.id)),
    new Set([setup.front, setup.rear]),
  );
  assert.ok(components.highlighted >= 4);
  assert.deepEqual(components.afterHide, [
    { kind: "mesh-face", meshId: setup.rear, id: 0 },
  ]);
  assert.deepEqual(components.restored, [
    { kind: "mesh-face", meshId: setup.front, id: 0 },
  ]);
  assert.deepEqual(components.points, [{ kind: "point", id: 1 }]);
  assert.deepEqual(
    new Set(components.allPoints.map((hit) => hit.id)),
    new Set([0, 1]),
  );
  assert.deepEqual(components.picturePoints, [1]);
  assert.deepEqual(components.mixedCounts, {
    points: 2,
    faces: 2,
    components: 0,
  });
  assert.ok(components.mixedHighlights >= 5);
  await page.screenshot({ path: resolve(artifacts, "mixed-selection.png") });
  const analytic = await page.evaluate(() => {
    const { viewer, engine } = window.fixture;
    viewer.clearPointCloud();
    viewer.setSourceMesh(undefined);
    engine.restore(new engine.constructor().snapshot());
    const surface = engine.addSurface("plane", {
      boundary: {
        outer: [
          [-4, -4],
          [4, -4],
          [4, 4],
          [-4, 4],
        ],
        holes: [
          [
            [-1, -1],
            [1, -1],
            [1, 1],
            [-1, 1],
          ],
        ],
      },
    });
    engine.setVisibility({ pointCloud: false, sourceMesh: false, cad: true });
    viewer.mainCamera.up.set(0, 1, 0);
    viewer.mainCamera.position.set(0, 0, 10);
    viewer.controls.target.set(0, 0, 0);
    viewer.mainCamera.lookAt(0, 0, 0);
    viewer.controls.update();
    const rect = document.querySelector("#main-canvas").getBoundingClientRect();
    const screen = (x, y, z) => {
      const p = viewer.mainCamera.position
        .clone()
        .set(x, y, z)
        .project(viewer.mainCamera);
      return [
        rect.left + ((p.x + 1) * rect.width) / 2,
        rect.top + ((1 - p.y) * rect.height) / 2,
      ];
    };
    const pick = (point, through) =>
      viewer.pickViewportRegion(...screen(...point), 5, {
        points: false,
        faces: true,
        components: true,
        through,
      });
    const hole = pick([0, 0, 0], false),
      holeThrough = pick([0, 0, 0], true);
    const surfaceHit = pick([2, 0, 0], false);
    const shape = engine.addShape("box", {
      position: [0, 0, 1],
      parameters: { size: [0.5, 0.5, 0.5] },
    });
    const shapeHit = pick([0, 0, 1], false);
    viewer.setRegionDraftMembership(
      viewer.regionMembershipFromHits(
        [...surfaceHit, ...shapeHit],
        "model:fixture.glb",
      ),
    );
    return {
      surface: surface.id,
      shape: shape.id,
      hole,
      holeThrough,
      surfaceHit,
      shapeHit,
      highlight: viewer.regionSelectionHighlight.children.length,
    };
  });
  assert.deepEqual(analytic.hole, []);
  assert.deepEqual(analytic.holeThrough, []);
  assert.deepEqual(analytic.surfaceHit, [
    { kind: "component", id: analytic.surface },
  ]);
  assert.deepEqual(analytic.shapeHit, [
    { kind: "component", id: analytic.shape },
  ]);
  assert.ok(analytic.highlight >= 4);
  await page.screenshot({
    path: resolve(artifacts, "cad-surface-highlight.png"),
  });
  assert.deepEqual(errors, []);
  await writeFile(
    resolve(artifacts, "results.json"),
    JSON.stringify({ marked, components, analytic, errors }, null, 2),
  );
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        "mesh-only brush",
        "large triangle interior",
        "visible-only depth",
        "select-through",
        "live highlight",
        "undo",
        "save/reload highlight",
        "whole components",
        "hidden faces",
        "filtered foreground occlusion",
        "picture point occlusion",
        "mixed selection",
        "CAD surfaces and shapes",
        "surface holes",
      ],
      artifacts,
    }),
  );
} finally {
  await browser.close();
  await server.close();
}
