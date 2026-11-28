import { afterEach, describe, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readSelectionFile,
  writeSceneOutput,
  writeSelectionAsset,
} from "./sceneSelectionFiles";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "cadground-selection-"));
  roots.push(root);
  await mkdir(join(root, "files"));
  await mkdir(join(root, "outputs"));
  return root;
};

describe("project selection files", () => {
  it("reads exact selections and writes immutable, reusable linked membership assets", async () => {
    const root = await fixture();
    const selection = { kind: "faces", source_key: "fixture", ids: [1, 3] };
    await writeFile(
      join(root, "files", "selection.json"),
      JSON.stringify(selection),
    );
    expect(await readSelectionFile(root, "files/selection.json")).toEqual(
      selection,
    );
    const asset = await writeSelectionAsset(root, selection);
    expect(await writeSelectionAsset(root, selection)).toEqual(asset);
    await writeSceneOutput(
      root,
      "outputs/model.glb",
      new Uint8Array([1, 2, 3]),
    );
    await expect(
      writeSceneOutput(root, "outputs/model.glb", new Uint8Array([9])),
    ).rejects.toThrow(/exist/);
    expect([...(await readFile(join(root, "outputs/model.glb")))]).toEqual([
      1, 2, 3,
    ]);
  });

  it("rejects traversal, links, nested references and dynamic file selections", async () => {
    const root = await fixture();
    await expect(
      readSelectionFile(root, "outputs/../secret.json"),
    ).rejects.toThrow(/traversal/);
    await symlink(join(root, "files"), join(root, "outputs", "linked"));
    await expect(
      writeSceneOutput(root, "outputs/linked/export.glb", new Uint8Array([1])),
    ).rejects.toThrow(/link/);
    for (const value of [
      { project_file_path: "files/second.json" },
      { kind: "unassigned" },
    ]) {
      await writeFile(
        join(root, "files", "invalid.json"),
        JSON.stringify(value),
      );
      await expect(
        readSelectionFile(root, "files/invalid.json"),
      ).rejects.toThrow(/exact IDs/);
    }
  });
});
