// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { CadgroundApp } from "./CadgroundApp";

let root: HTMLElement;
let canvas: HTMLCanvasElement;
let tooltip: HTMLElement;
let pick: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  root = document.createElement("div");
  document.body.replaceChildren(root);
  pick = vi.fn(() => ({ objectId: "upper-panels", name: "Panel antennas · Upper", componentName: "Panel A01" }));
  const app = Object.assign(Object.create(CadgroundApp.prototype), {
    root, engine: new CadgroundEngine(), viewer: { pickViewportObject: pick }, workspaceId: "tower",
  }) as { template(): string; bindControls(): void };
  root.innerHTML = app.template();
  app.bindControls();
  canvas = root.querySelector("#main-canvas")!;
  tooltip = root.querySelector("#object-hover-tooltip")!;
  vi.spyOn(root.querySelector("#main-viewport")!, "getBoundingClientRect").mockReturnValue({
    left: 0, top: 0, width: 600, height: 400, right: 600, bottom: 400,
  } as DOMRect);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function move(buttons = 0): void {
  canvas.dispatchEvent(new PointerEvent("pointermove", {
    clientX: 100, clientY: 100, pointerType: "mouse", buttons,
  }));
}

describe("object hover tooltips", () => {
  it("shows group and component names after hovering, as plain text", () => {
    pick.mockReturnValue({ objectId: "panel", name: "<img src=x>", componentName: "Panel A01" });
    move();
    expect(pick).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(tooltip.hidden).toBe(false);
    expect(tooltip.querySelector("strong")!.textContent).toBe("<img src=x>");
    expect(tooltip.querySelector("img")).toBeNull();
    expect(tooltip.querySelector("span")!.textContent).toBe("Panel A01");
  });

  it.each(["pointerleave", "pointerdown", "wheel", "keydown"])("cancels a pending tooltip on %s", (event) => {
    move();
    canvas.dispatchEvent(new Event(event));
    vi.advanceTimersByTime(200);
    expect(pick).not.toHaveBeenCalled();
    expect(tooltip.hidden).toBe(true);
  });

  it("hides on dragging and on empty space without showing a stale name", () => {
    move();
    vi.advanceTimersByTime(150);
    expect(tooltip.hidden).toBe(false);
    move(1);
    vi.advanceTimersByTime(200);
    expect(pick).toHaveBeenCalledTimes(1);
    expect(tooltip.hidden).toBe(true);
    pick.mockReturnValue(undefined);
    move();
    vi.advanceTimersByTime(150);
    expect(tooltip.hidden).toBe(true);
  });
});
