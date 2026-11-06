import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DEMO_SCENES, demoSceneById } from "./demoScenes";

describe("public demo gallery", () => {
  it("offers the two bundled scenes first, followed by the optional survey", () => {
    expect(DEMO_SCENES.map(scene => scene.id)).toEqual([
      "drone-roof-inspection", "scaniverse-room", "transmission-tower-22",
    ]);
    for (const scene of DEMO_SCENES) expect(demoSceneById(scene.id)).toBe(scene);
  });

  it("ships real geometry for both bundled examples, previews and author notices", async () => {
    for (const scene of DEMO_SCENES) {
      const preview = await readFile(new URL(`../public${scene.previewUrl}`, import.meta.url));
      expect(preview.toString("ascii", 8, 12)).toBe("WEBP");
      const notice = await readFile(new URL(`..${scene.licenseNoticeUrl}`, import.meta.url), "utf8");
      expect(notice).toContain(scene.credit!.split(" · ")[0]);
    }
    for (const [id, signature] of [["drone-roof-inspection", "glTF"], ["scaniverse-room", "ply"]]) {
      const scene = demoSceneById(id!)!;
      const file = await readFile(new URL(`..${scene.url}`, import.meta.url));
      expect(file.toString("ascii", 0, signature!.length)).toBe(signature);
    }
  });

  it("pairs the aligned tower mesh with the full measured cloud", async () => {
    const tower = demoSceneById("transmission-tower-22")!;
    const manifest = JSON.parse(await readFile(new URL(`..${tower.conversionManifestUrl}`, import.meta.url), "utf8"));
    expect(tower.url).toMatch(/\.mesh\.glb$/);
    expect(tower.previewSourceUrl).toMatch(/\.copc\.laz$/);
    expect(manifest.preview).toMatchObject({ format: "COPC", sampled: false, pointCount: 52_294_655 });
    expect(tower.progressivePointCloud?.sourcePointCount).toBe(manifest.preview.pointCount);
  });
});
