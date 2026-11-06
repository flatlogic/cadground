// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { CadgroundViewer } from "./CadgroundViewer";

// Keep real cameras, OrbitControls, event listeners, and engine subscriptions.
// Only the WebGL drawing surface is unavailable in jsdom.
vi.mock("three", async (importOriginal) => {
  const three = await importOriginal<typeof import("three")>();
  return {
    ...three,
    WebGLRenderer: class {
      domElement: HTMLCanvasElement;
      constructor({ canvas }: { canvas: HTMLCanvasElement }) {
        this.domElement = canvas;
      }
      setPixelRatio() {}
      setSize() {}
      render() {}
      dispose() {}
    },
  };
});

describe("manual navigation from drone POV", () => {
  let engine: CadgroundEngine;
  let viewer: CadgroundViewer;
  let canvas: HTMLCanvasElement;
  let frame: FrameRequestCallback;

  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
    });
    document.body.innerHTML = '<div id="main"><canvas></canvas></div><div id="preview"><canvas></canvas></div>';
    canvas = document.querySelector("#main canvas")!;
    canvas.style.setProperty("--cg-viewport", "#ffffff");
    canvas.setPointerCapture = vi.fn();
    canvas.releasePointerCapture = vi.fn();
    Object.defineProperties(canvas, {
      clientWidth: { value: 800 },
      clientHeight: { value: 600 },
    });
    engine = new CadgroundEngine();
    viewer = new CadgroundViewer({
      mainCanvas: canvas,
      mainViewport: document.querySelector("#main")!,
      previewCanvas: document.querySelector("#preview canvas")!,
      previewViewport: document.querySelector("#preview")!,
    }, engine);
    engine.setViewportMode("drone");
  });

  afterEach(() => {
    viewer.dispose();
    vi.unstubAllGlobals();
  });

  function pointer(type: string, x: number, y: number): void {
    canvas.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: "mouse", isPrimary: true,
      button: 0, buttons: type === "pointerup" ? 0 : 1,
      clientX: x, clientY: y, bubbles: true,
    }));
  }

  it.each(["walk", "orbit"] as const)("selecting %s keeps the visible camera pose and leaves the drone unchanged", (mode) => {
    const before = viewer.getUserViewpoint();
    const drones = engine.snapshot().drones;
    viewer.setNavigationMode(mode);
    const after = viewer.getUserViewpoint();

    expect(after.viewportMode).toBe("overview");
    after.camera.position.forEach((value, index) => {
      expect(value).toBeCloseTo(before.camera.position[index]!, 10);
    });
    after.camera.forward.forEach((value, index) => {
      expect(value).toBeCloseTo(before.camera.forward[index]!);
    });
    expect(after.projection).toEqual(before.projection);
    expect(engine.snapshot().drones).toEqual(drones);
  });

  it.each(["walk", "orbit"] as const)("the first %s drag moves the view without moving the drone", (mode) => {
    viewer.setNavigationMode(mode);
    engine.setViewportMode("drone");
    const before = viewer.getUserViewpoint();
    const drones = engine.snapshot().drones;

    pointer("pointerdown", 200, 200);
    pointer("pointermove", 280, 220);
    pointer("pointerup", 280, 220);
    frame(performance.now() + 50);

    const after = viewer.getUserViewpoint();
    expect(after.viewportMode).toBe("overview");
    expect(after.camera.forward).not.toEqual(before.camera.forward);
    expect(engine.snapshot().drones).toEqual(drones);
  });

  it("the first wheel gesture zooms out of drone POV", () => {
    const before = viewer.getUserViewpoint();
    const drones = engine.snapshot().drones;
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, cancelable: true }));

    expect(viewer.getUserViewpoint().viewportMode).toBe("overview");
    expect(viewer.getUserViewpoint().camera.position).not.toEqual(before.camera.position);
    expect(engine.snapshot().drones).toEqual(drones);
  });

  it("W starts moving immediately and keyup stops movement", () => {
    const before = viewer.getUserViewpoint();
    const drones = engine.snapshot().drones;
    canvas.focus();
    canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
    frame(performance.now() + 50);
    const moved = viewer.getUserViewpoint();
    expect(moved.viewportMode).toBe("overview");
    expect(moved.camera.position).not.toEqual(before.camera.position);
    canvas.dispatchEvent(new KeyboardEvent("keyup", { code: "KeyW" }));
    frame(performance.now() + 100);
    viewer.getUserViewpoint().camera.position.forEach((value, index) => {
      expect(value).toBeCloseTo(moved.camera.position[index]!, 10);
    });
    expect(engine.snapshot().drones).toEqual(drones);
  });

  it("does not leave drone POV for unrelated keys or chat typing", () => {
    canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyP" }));
    canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", metaKey: true }));
    const input = document.createElement("textarea");
    document.body.append(input);
    input.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", bubbles: true }));
    expect(engine.snapshot().viewportMode).toBe("drone");
  });

  it("keeps navigation disabled while painting a point region", () => {
    viewer.setRegionBrushInteractionActive(true);
    const before = viewer.getUserViewpoint();
    pointer("pointerdown", 200, 200);
    pointer("pointermove", 280, 220);
    pointer("pointerup", 280, 220);
    canvas.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW" }));
    canvas.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 }));
    frame(performance.now() + 50);
    expect(viewer.getUserViewpoint()).toEqual(before);
  });

  it("leaves an existing overview pose unchanged on pointerdown", () => {
    engine.setViewportMode("overview");
    const before = viewer.getUserViewpoint();
    pointer("pointerdown", 200, 200);
    expect(viewer.getUserViewpoint()).toEqual(before);
    pointer("pointerup", 200, 200);
  });
});
