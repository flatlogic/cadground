import { BufferAttribute, BufferGeometry, Group, Points } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { CadgroundEngine } from "../core/CadgroundEngine";
import { UNMEASURED, type FitReply } from "../fit/heatmap";
import { FitHeatmap } from "./FitHeatmap";

afterEach(() => vi.unstubAllGlobals());

it("colours arriving chunks, ignores evictions and discards late replies across revisions", async () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: (_event: { data: FitReply }) => {} };
  vi.stubGlobal("Worker", class { constructor() { return worker; } });
  const scene = new Group();
  const add = (offset: number) => {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array([0, 0, offset]), 3));
    const cloud = new Points(geometry);
    cloud.userData.pointIdStart = 400;
    scene.add(cloud);
    return cloud;
  };
  const engine = new CadgroundEngine();
  const start = () => new FitHeatmap(engine.snapshot(), {}, undefined, {}, undefined, () => scene.children as Points[], vi.fn());
  const reply = (distance: number) => worker.onmessage({ data: {
    kind: "points", distances: new Float32Array([distance]), entities: new Uint32Array([0]),
  } });
  const fit = start();
  const removed = add(0.1);
  fit.active = true;
  fit.update();
  expect(worker.postMessage.mock.calls[1]![0]).toMatchObject({ kind: "points", start: 400 });
  scene.remove(removed);
  const loaded = add(0.02);
  reply(0.1);
  expect(fit.inspect(loaded, 0).distance).toBe(UNMEASURED);
  reply(0.02);
  expect(fit.inspect(loaded, 0).distance).toBeCloseTo(0.02);
  expect(fit.completed).toBe(fit.total);
  const count = worker.postMessage.mock.calls.length;
  fit.tolerance.value = 0.01;
  fit.update();
  expect(worker.postMessage).toHaveBeenCalledTimes(count);
  const next = add(0.4);
  next.visible = false;
  fit.update();
  expect(worker.postMessage).toHaveBeenCalledTimes(count);
  next.visible = true;
  fit.update();
  const stale = worker.onmessage;
  fit.dispose();
  await expect(fit.result).rejects.toThrow("cancelled");
  engine.addShape("sphere");
  const replacement = start();
  replacement.active = true;
  replacement.update();
  stale({ data: { kind: "points", distances: new Float32Array([0.4]), entities: new Uint32Array([0]) } });
  expect(replacement.inspect(loaded, 0).distance).toBe(UNMEASURED);
  expect(replacement.inspect(next, 0).distance).toBe(UNMEASURED);
  replacement.dispose();
  await expect(replacement.result).rejects.toThrow("cancelled");
});
