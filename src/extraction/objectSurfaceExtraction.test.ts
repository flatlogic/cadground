import { CODEX_MODEL_CATALOG_ARGS } from "../codex/modelCatalog";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  afterEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  colorObject,
  extractObjectSurface,
  objectColoringInstruction,
  type ObjectImageColorer,
} from "./objectSurfaceExtraction";

const temporaryDirectories: string[] = [];
const originalOpenAiApiKey = process.env.OPENAI_API_KEY;
const originalObjectColoringModel =
  process.env.CADGROUND_OBJECT_COLORING_MODEL;
const originalCodexCommand =
  process.env.CADGROUND_CODEX_COMMAND;
const originalCodexTestLog =
  process.env.CADGROUND_CODEX_TEST_LOG;
const originalCodexTestEdited =
  process.env.CADGROUND_CODEX_TEST_EDITED;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (originalOpenAiApiKey === undefined) {
    delete process.env.OPENAI_API_KEY;
  } else {
    process.env.OPENAI_API_KEY = originalOpenAiApiKey;
  }
  if (originalObjectColoringModel === undefined) {
    delete process.env.CADGROUND_OBJECT_COLORING_MODEL;
  } else {
    process.env.CADGROUND_OBJECT_COLORING_MODEL =
      originalObjectColoringModel;
  }
  if (originalCodexCommand === undefined) {
    delete process.env.CADGROUND_CODEX_COMMAND;
  } else {
    process.env.CADGROUND_CODEX_COMMAND = originalCodexCommand;
  }
  if (originalCodexTestLog === undefined) {
    delete process.env.CADGROUND_CODEX_TEST_LOG;
  } else {
    process.env.CADGROUND_CODEX_TEST_LOG =
      originalCodexTestLog;
  }
  if (originalCodexTestEdited === undefined) {
    delete process.env.CADGROUND_CODEX_TEST_EDITED;
  } else {
    process.env.CADGROUND_CODEX_TEST_EDITED =
      originalCodexTestEdited;
  }
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

const image = async (
  targets: Array<[number, number, number, number]>,
  targetColor: [number, number, number],
): Promise<Buffer> => {
  const width = 64;
  const height = 64;
  const data = Buffer.alloc(width * height * 4, 255);
  const rectangles: Array<{
    bounds: [number, number, number, number];
    color: [number, number, number];
  }> = [
    {
      bounds: [40, 40, 50, 50],
      color: [20, 20, 20],
    },
    ...targets.map((bounds) => ({
      bounds,
      color: targetColor,
    })),
  ];
  for (const rectangle of rectangles) {
    for (
      let y = rectangle.bounds[1];
      y <= rectangle.bounds[3];
      y += 1
    ) {
      for (
        let x = rectangle.bounds[0];
        x <= rectangle.bounds[2];
        x += 1
      ) {
        const offset = (y * width + x) * 4;
        data[offset] = rectangle.color[0];
        data[offset + 1] = rectangle.color[1];
        data[offset + 2] = rectangle.color[2];
      }
    }
  }
  return sharp(data, {
    raw: {
      width,
      height,
      channels: 4,
    },
  })
    .png()
    .toBuffer();
};

const visiblePly = (
  points: Array<{
    pointId: number;
    pixel: [number, number];
    point?: [number, number, number];
  }>,
): Buffer => {
  const header = Buffer.from(
    `ply
format binary_little_endian 1.0
element vertex ${points.length}
property float x
property float y
property float z
property float camera_x
property float camera_y
property float camera_z
property float pixel_x
property float pixel_y
property float depth
property float camera_distance
property uint point_id
property uchar red
property uchar green
property uchar blue
end_header
`,
    "ascii",
  );
  const records = Buffer.alloc(points.length * 47);
  points.forEach((point, index) => {
    const offset = index * 47;
    records.writeFloatLE(point.point?.[0] ?? 0, offset);
    records.writeFloatLE(point.point?.[1] ?? 0, offset + 4);
    records.writeFloatLE(point.point?.[2] ?? 0, offset + 8);
    records.writeFloatLE(point.pixel[0], offset + 24);
    records.writeFloatLE(point.pixel[1], offset + 28);
    records.writeUInt32LE(point.pointId, offset + 40);
  });
  return Buffer.concat([header, records]);
};

describe("object surface extraction", () => {
  it.each([
    ['unexpected status 422: {"error":"ai_allowance_unavailable","message":"Unsupported model or request fields for allowance dispatch"}', true],
    ['unexpected status 422: {"error":"ai_allowance_unavailable","message":"Paid provider tools require their own allowance bounds"}', true],
    ['unexpected status 503: {"error":"ai_allowance_unavailable","message":"Provider token preflight failed"}', false],
  ])("explains an excluded image edit without hiding other failures: %s", async (diagnostic, excluded) => {
    delete process.env.OPENAI_API_KEY;
    const directory = await mkdtemp(join(tmpdir(), "cadground-image-allowance-"));
    temporaryDirectories.push(directory);
    const command = join(directory, "fake-codex");
    const log = join(directory, "call.json");
    await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.CADGROUND_CODEX_TEST_LOG, JSON.stringify({ cwd: process.cwd() }));
process.stderr.write(${JSON.stringify(diagnostic)});
process.exitCode = 1;
`, { mode: 0o700 });
    process.env.CADGROUND_CODEX_COMMAND = command;
    process.env.CADGROUND_CODEX_TEST_LOG = log;
    const serverError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failure = await colorObject("picture", Buffer.from("image"), 64, 64, "object").catch(error => error);
      expect(failure).toBeInstanceOf(Error);
      if (excluded) {
        expect(failure.message).toBe("Automatic surface extraction uses image generation, which is temporarily unavailable with AI allowance. Use source point coordinates or manual region selection instead.");
        expect(failure.cause).toMatchObject({ message: diagnostic });
        expect(serverError).toHaveBeenCalledWith("[CADground Codex image edit] Allowance rejected image generation.", diagnostic);
      } else {
        expect(failure.message).toBe(diagnostic);
        expect(serverError).not.toHaveBeenCalled();
      }
      const { cwd } = JSON.parse(await readFile(log, "utf8"));
      await expect(readFile(join(cwd, "input.png"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      serverError.mockRestore();
    }
  });

  it("cancels sibling image edits and waits for their cleanup when one picture fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cadground-sibling-cancel-"));
    temporaryDirectories.push(directory);
    const original = await image([[15, 15, 25, 25]], [30, 30, 30]);
    let fail!: (error: Error) => void;
    let finishCleanup!: () => void;
    let siblingSignal: AbortSignal | undefined;
    const colorer: ObjectImageColorer = async (pictureId, _png, _width, _height, _description, signal) => {
      if (pictureId === "first") return new Promise((_resolve, reject) => { fail = reject; });
      siblingSignal = signal;
      return new Promise((_resolve, reject) => {
        finishCleanup = () => reject(signal?.reason ?? new Error("fixture cleanup"));
      });
    };
    let settled = false;
    const extraction = extractObjectSurface({
      objectId: "object", objectDescription: "object", outputDirectory: directory,
      pictures: ["first", "second"].map(pictureId => ({ pictureId, png: original, visiblePointsPath: "unused" })),
    }, colorer).catch(error => error).finally(() => { settled = true; });
    await vi.waitFor(() => expect(finishCleanup).toBeTypeOf("function"));
    fail(new Error("first image failed"));
    try {
      await vi.waitFor(() => expect(siblingSignal?.aborted).toBe(true));
      expect(settled).toBe(false);
    } finally {
      finishCleanup();
    }
    expect(await extraction).toMatchObject({ message: "first image failed" });
  });

  it("cancels an OpenAI image request with the owning task signal", async () => {
    process.env.OPENAI_API_KEY = "fixture-not-a-real-key";
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    let rejectRequest!: (error: Error) => void;
    vi.stubGlobal("fetch", vi.fn((_url, options) => {
      requestSignal = options.signal;
      return new Promise((_resolve, reject) => {
        rejectRequest = reject;
        requestSignal!.addEventListener("abort", () => reject(requestSignal!.reason), { once: true });
      });
    }));
    const editing = colorObject("picture", Buffer.from("image"), 64, 64, "object", controller.signal);
    const rejected = editing.catch(error => error);
    try {
      await vi.waitFor(() => expect(requestSignal).toBeDefined());
      controller.abort(new Error("Free editor disconnected"));
      expect(requestSignal!.aborted).toBe(true);
      expect(await rejected).toMatchObject({ message: "Free editor disconnected" });
    } finally {
      rejectRequest(new Error("fixture cleanup"));
      await rejected;
    }
  });

  it("kills the isolated image editor and its normal child on cancellation", async () => {
    delete process.env.OPENAI_API_KEY;
    const directory = await mkdtemp(join(tmpdir(), "cadground-image-cancel-"));
    temporaryDirectories.push(directory);
    const command = join(directory, "fake-codex");
    const log = join(directory, "processes.json");
    await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.CADGROUND_CODEX_TEST_LOG, JSON.stringify({ parent: process.pid, child: child.pid }));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    process.env.CADGROUND_CODEX_COMMAND = command;
    process.env.CADGROUND_CODEX_TEST_LOG = log;
    const controller = new AbortController();
    const editing = colorObject("picture", Buffer.from("image"), 64, 64, "object", controller.signal).catch(error => error);
    let pids: { parent: number; child: number } | undefined;
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    };
    try {
      await vi.waitFor(async () => { pids = JSON.parse(await readFile(log, "utf8")); }, { timeout: 5000 });
      controller.abort(new Error("Free editor disconnected"));
      await vi.waitFor(() => {
        expect(alive(pids!.parent)).toBe(false);
        expect(alive(pids!.child)).toBe(false);
      }, { timeout: 3000 });
      expect(await editing).toMatchObject({ message: "Free editor disconnected" });
    } finally {
      controller.abort(new Error("fixture cleanup"));
      for (const pid of pids ? [pids.child, pids.parent] : []) {
        if (alive(pid)) process.kill(pid, "SIGKILL");
      }
      await editing;
    }
  }, 10_000);

  it("rejects a late successful image edit without writing its artifacts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cadground-late-image-"));
    temporaryDirectories.push(directory);
    const original = await image([[15, 15, 25, 25]], [30, 30, 30]);
    const edited = await image([[15, 15, 25, 25]], [255, 0, 0]);
    const ply = join(directory, "visible.ply");
    await writeFile(ply, visiblePly([{ pointId: 101, pixel: [18, 18] }]));
    const controller = new AbortController();
    let finish!: (image: Buffer) => void;
    const colorer = vi.fn(() => new Promise<Buffer>(resolve => { finish = resolve; }));
    const extraction = extractObjectSurface({
      objectId: "object", objectDescription: "object", signal: controller.signal,
      pictures: [{ pictureId: "picture", png: original, visiblePointsPath: ply }],
      outputDirectory: join(directory, "output"),
    }, colorer);
    const rejected = extraction.catch(error => error);
    await vi.waitFor(() => expect(colorer).toHaveBeenCalledOnce());
    controller.abort(new Error("Free editor disconnected"));
    finish(edited);
    expect(await rejected).toMatchObject({ message: "Free editor disconnected" });
    await expect(readFile(join(directory, "output/01-picture-colored.png"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("colors each original image and returns the stable point-ID union", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "cadground-object-surface-"),
    );
    temporaryDirectories.push(directory);
    const original = await image(
      [[15, 15, 25, 25]],
      [30, 30, 30],
    );
    const edited = await image(
      [[15, 15, 25, 25]],
      [255, 0, 0],
    );
    const firstPly = join(directory, "first.ply");
    const secondPly = join(directory, "second.ply");
    await writeFile(
      firstPly,
      visiblePly([
        { pointId: 101, pixel: [18, 18], point: [1, 2, 3] },
        { pointId: 102, pixel: [23, 23], point: [4, 5, 6] },
        { pointId: 900, pixel: [45, 45], point: [20, 20, 20] },
      ]),
    );
    await writeFile(
      secondPly,
      visiblePly([
        { pointId: 102, pixel: [20, 20], point: [4, 5, 6] },
        { pointId: 103, pixel: [24, 24], point: [-1, 8, 2] },
        { pointId: 901, pixel: [45, 45], point: [30, 30, 30] },
      ]),
    );
    const colorer: ObjectImageColorer = async (
      _pictureId,
      _png,
      width,
      height,
      description,
    ) => {
      expect([width, height]).toEqual([64, 64]);
      expect(description).toBe("north-facing rectangular panel");
      return edited;
    };

    const result = await extractObjectSurface(
      {
        objectId: "panel-1",
        objectDescription: "north-facing rectangular panel",
        pictures: [
          {
            pictureId: "picture-1",
            png: original,
            visiblePointsPath: firstPly,
          },
          {
            pictureId: "picture-2",
            png: original,
            visiblePointsPath: secondPly,
          },
        ],
        outputDirectory: join(directory, "output"),
      },
      colorer,
    );

    expect(result.pointIds).toEqual([101, 102, 103]);
    expect(result.volume.kind).toBe("obb");
    expect(result.volume.center.every(Number.isFinite)).toBe(true);
    expect(result.pictures).toHaveLength(2);
    const colored = await sharp(
      await readFile(result.pictures[0]!.coloredImagePath),
    )
      .ensureAlpha()
      .raw()
      .toBuffer();
    const targetOffset = (18 * 64 + 18) * 4;
    const distractorOffset = (45 * 64 + 45) * 4;
    expect([...colored.subarray(targetOffset, targetOffset + 3)]).toEqual(
      [255, 0, 0],
    );
    expect([
      ...colored.subarray(distractorOffset, distractorOffset + 3),
    ]).toEqual([20, 20, 20]);
  });

  it("registers from unchanged scene structure after a global color shift", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "cadground-object-surface-"),
    );
    temporaryDirectories.push(directory);
    const width = 64;
    const height = 64;
    const originalData = Buffer.alloc(width * height * 4);
    const editedData = Buffer.alloc(width * height * 4);
    let seed = 123456789;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 4;
        seed = (1664525 * seed + 1013904223) >>> 0;
        const value = 70 + (seed % 150);
        originalData[offset] = value;
        originalData[offset + 1] = Math.round(value * 0.9);
        originalData[offset + 2] = Math.round(value * 0.8);
        originalData[offset + 3] = 255;
        editedData[offset] = Math.min(255, value + 20);
        editedData[offset + 1] = Math.round(value * 0.75 + 30);
        editedData[offset + 2] = Math.round(value * 0.5 + 50);
        editedData[offset + 3] = 255;
        if (x >= 16 && x <= 28 && y >= 16 && y <= 28) {
          editedData[offset] = 255;
          editedData[offset + 1] = 0;
          editedData[offset + 2] = 0;
        }
      }
    }
    const original = await sharp(originalData, {
      raw: {
        width,
        height,
        channels: 4,
      },
    })
      .png()
      .toBuffer();
    const edited = await sharp(editedData, {
      raw: {
        width,
        height,
        channels: 4,
      },
    })
      .png()
      .toBuffer();
    const ply = join(directory, "visible.ply");
    await writeFile(
      ply,
      visiblePly([
        { pointId: 101, pixel: [20, 20] },
        { pointId: 900, pixel: [45, 45] },
      ]),
    );

    const result = await extractObjectSurface(
      {
        objectId: "fixture-1",
        objectDescription: "the visible fixture",
        pictures: [
          {
            pictureId: "picture-1",
            png: original,
            visiblePointsPath: ply,
          },
        ],
        outputDirectory: join(directory, "output"),
      },
      async () => edited,
    );

    expect(result.pointIds).toEqual([101]);
  });

  it("rejects an edit that does not color the described object", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "cadground-object-surface-"),
    );
    temporaryDirectories.push(directory);
    const original = await image(
      [[15, 15, 25, 25]],
      [30, 30, 30],
    );
    const ply = join(directory, "visible.ply");
    await writeFile(
      ply,
      visiblePly([{ pointId: 101, pixel: [18, 18] }]),
    );

    await expect(
      extractObjectSurface(
        {
          objectId: "panel-1",
          objectDescription: "north-facing rectangular panel",
          pictures: [
            {
              pictureId: "picture-1",
              png: original,
              visiblePointsPath: ply,
            },
          ],
          outputDirectory: join(directory, "output"),
        },
        async () => original,
      ),
    ).rejects.toThrow("no newly colored red target pixels");
  });

  it("builds the model instruction internally from object description data", () => {
    const instruction = objectColoringInstruction(
      "third panel from the west",
    );
    expect(instruction).toContain(
      "<object-description>\nthird panel from the west\n</object-description>",
    );
    expect(instruction).toMatch(
      /pure\s+solid red \(#FF0000\)/,
    );
  });

  it("uses the image edit API when OPENAI_API_KEY is present", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    process.env.CADGROUND_OBJECT_COLORING_MODEL =
      "test-image-model";
    const edited = Buffer.from("edited-image");
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        expect(init?.method).toBe("POST");
        expect(init?.headers).toEqual({
          Authorization: "Bearer test-key",
        });
        const form = init?.body;
        expect(form).toBeInstanceOf(FormData);
        const fields = form as FormData;
        expect(fields.get("model")).toBe("test-image-model");
        expect(fields.get("size")).toBe("1280x720");
        expect(fields.get("quality")).toBe("medium");
        expect(fields.get("output_format")).toBe("png");
        expect(fields.get("image")).toBeInstanceOf(Blob);
        expect(fields.get("prompt")).toBe(
          objectColoringInstruction(
            "second enclosure east of the mast",
          ),
        );
        return new Response(
          JSON.stringify({
            data: [{ b64_json: edited.toString("base64") }],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-request-id": "request-test",
            },
          },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      colorObject(
        "picture-01",
        Buffer.from("original-image"),
        1280,
        720,
        "second enclosure east of the mast",
      ),
    ).resolves.toEqual(edited);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.openai.com/v1/images/edits",
      expect.any(Object),
    );
  });

  it("launches an isolated Codex image edit when OPENAI_API_KEY is absent", async () => {
    delete process.env.OPENAI_API_KEY;
    const directory = await mkdtemp(
      join(tmpdir(), "cadground-fake-codex-"),
    );
    temporaryDirectories.push(directory);
    const fakeCodex = join(directory, "fake-codex");
    const editedPath = join(directory, "edited.png");
    const logPath = join(directory, "codex-call.json");
    const edited = await image(
      [[15, 15, 25, 25]],
      [255, 0, 0],
    );
    const oversizedEdited = await sharp(edited)
      .resize(128, 128, { kernel: "nearest" })
      .png()
      .toBuffer();
    await writeFile(editedPath, oversizedEdited);
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, "utf8");
const imageIndex = args.indexOf("--image");
const output = /<output-path>\\n([^\\n]+)\\n<\\/output-path>/.exec(prompt)?.[1];
if (imageIndex < 0 || !output) {
  process.stderr.write("Missing image input or output path.\\n");
  process.exit(2);
}
fs.copyFileSync(
  process.env.CADGROUND_CODEX_TEST_EDITED,
  output,
);
fs.writeFileSync(
  process.env.CADGROUND_CODEX_TEST_LOG,
  JSON.stringify({
    args,
    cwd: process.cwd(),
    // Resolve macOS temporary-directory aliases before the job removes them.
    inputPath: fs.realpathSync(args[imageIndex + 1]),
    outputPath: fs.realpathSync(output),
    prompt,
  }),
);
`,
      "utf8",
    );
    await chmod(fakeCodex, 0o755);
    process.env.CADGROUND_CODEX_COMMAND = fakeCodex;
    process.env.CADGROUND_CODEX_TEST_LOG = logPath;
    process.env.CADGROUND_CODEX_TEST_EDITED = editedPath;
    const original = await image(
      [[15, 15, 25, 25]],
      [30, 30, 30],
    );
    const visiblePointsPath = join(directory, "visible.ply");
    await writeFile(
      visiblePointsPath,
      visiblePly([
        { pointId: 101, pixel: [18, 18] },
        { pointId: 900, pixel: [45, 45] },
      ]),
    );

    const result = await extractObjectSurface({
      objectId: "enclosure-2",
      objectDescription: "the second enclosure east of the mast",
      pictures: [
        {
          pictureId: "picture-codex",
          png: original,
          visiblePointsPath,
        },
      ],
      outputDirectory: join(directory, "output"),
    });

    expect(result.pointIds).toEqual([101]);
    expect(result.pictures).toHaveLength(1);
    await expect(
      sharp(await readFile(result.pictures[0]!.coloredImagePath)).metadata(),
    ).resolves.toMatchObject({
      format: "png",
      width: 64,
      height: 64,
    });
    const call = JSON.parse(
      await readFile(logPath, "utf8"),
    ) as {
      args: string[];
      cwd: string;
      inputPath: string;
      outputPath: string;
      prompt: string;
    };
    expect(call.args.slice(0, 5)).toEqual([
      ...CODEX_MODEL_CATALOG_ARGS,
      "--ask-for-approval",
      "never",
      "exec",
    ]);
    expect(call.args).toContain("--ephemeral");
    expect(call.args).toContain("--ignore-user-config");
    expect(call.args).toContain("--skip-git-repo-check");
    expect(call.args).toContain("workspace-write");
    expect(call.args).toContain("gpt-5.6-sol");
    expect(call.args).toContain(
      'model_reasoning_effort="none"',
    );
    expect(call.inputPath).toBe(join(call.cwd, "input.png"));
    expect(call.outputPath).toBe(join(call.cwd, "output.png"));
    expect(call.prompt).toContain("$imagegen");
    expect(call.prompt).toContain(
      "<object-description>\nthe second enclosure east of the mast\n</object-description>",
    );
    expect(call.prompt).toContain(
      "The output must be a PNG with exactly 64x64 pixels.",
    );
  });
});
