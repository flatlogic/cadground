import { constants } from "node:fs";
import {
  appendFile,
  copyFile,
  link,
  mkdir,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { pathToFileURL } from "node:url";
import type {
  BrowserSceneDocument,
  McpToolTraceEntry,
  ReconstructionQaReport,
  ReconstructionRunState,
  RegistrationReviewRecord,
  RelationshipReviewRecord,
} from "../bridge/protocol";
import type { CameraCapture } from "../core/types";
import { serializeSceneExport } from "../persistence/sceneExchange";

const PROJECT_ROOT = resolve(import.meta.dirname, "../..");
const ARTIFACT_ROOT = join(PROJECT_ROOT, "artifacts");

const safeSegment = (value: string): string => {
  const normalized = value
    .normalize("NFKD")
    .replace(/[^\w.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return normalized || "scene";
};

const sceneLabel = (document: BrowserSceneDocument): string =>
  document.source.kind === "builtin"
    ? document.source.id
    : document.source.name;

const pngBytes = (dataUrl: string): Buffer => {
  const match = /^data:image\/png;base64,(.+)$/s.exec(dataUrl);
  if (!match?.[1]) {
    throw new Error("Run picture does not contain PNG data.");
  }
  return Buffer.from(match[1], "base64");
};

const errorCode = (error: unknown): string | undefined =>
  error && typeof error === "object" && "code" in error
    ? String(error.code)
    : undefined;

export class ReconstructionRunArchive {
  readonly runId: string;
  readonly directory: string;
  readonly scenePath: string;
  readonly reportPath: string;

  private queue = Promise.resolve();
  private pendingScene?: {
    document: BrowserSceneDocument;
    revision: number;
    modelRevision: number;
  };
  private sceneWriteQueued = false;
  private lastQueuedModelRevision?: number;
  private lastError?: Error;
  private readonly archivedTargets = new Set<string>();

  constructor(
    root: string,
    runId: string,
    document: BrowserSceneDocument,
  ) {
    this.runId = runId;
    this.directory = resolve(
      root,
      `${safeSegment(sceneLabel(document))}--${runId}`,
    );
    this.scenePath = join(this.directory, "scene", "latest.json");
    this.reportPath = join(this.directory, "reconstruction-report.md");
  }

  initialize(
    run: ReconstructionRunState,
    document: BrowserSceneDocument,
    sessionRevision: number,
  ): void {
    this.enqueue(async () => {
      await Promise.all(
        [
          "captures",
          "files",
          "geometry/pictures",
          "geometry/scenes",
          "meshes",
          "pictures",
          "qa",
          "reviews",
          "scene",
          "stages",
          "trace",
        ].map((directory) =>
          mkdir(join(this.directory, directory), {
            recursive: true,
          }),
        ),
      );
    });
    this.updateRun(run);
    this.saveScene(document, sessionRevision);
  }

  updateRun(run: ReconstructionRunState): void {
    this.enqueue(() =>
      this.atomicWrite(
        join(this.directory, "run.json"),
        `${JSON.stringify(
          {
            format: "cadground-reconstruction-run",
            version: 1,
            run,
          },
          null,
          2,
        )}\n`,
      ),
    );
  }

  saveScene(
    document: BrowserSceneDocument,
    sessionRevision: number,
  ): void {
    this.pendingScene = {
      document,
      revision: sessionRevision,
      modelRevision: document.scene.modelRevision,
    };
    if (
      this.lastQueuedModelRevision ===
      document.scene.modelRevision
    ) {
      return;
    }
    this.lastQueuedModelRevision = document.scene.modelRevision;
    this.queueSceneWrite();

    for (const mesh of document.scene.meshes) {
      const path = mesh.reconstruction?.asset?.path;
      if (path) {
        this.archiveFile(
          path,
          join(
            "meshes",
            safeSegment(mesh.reconstruction?.asset?.id ?? mesh.id),
            basename(path),
          ),
        );
      }
    }
  }

  private queueSceneWrite(): void {
    if (this.sceneWriteQueued || !this.pendingScene) {
      return;
    }
    this.sceneWriteQueued = true;
    this.enqueue(async () => {
      try {
        while (this.pendingScene) {
          const pending = this.pendingScene;
          this.pendingScene = undefined;
          const payload = serializeSceneExport(
            this.portableDocument(pending.document),
            {
              reconstructionId: this.runId,
              sessionRevision: pending.revision,
            },
          );
          await this.atomicWrite(this.scenePath, payload);
          if (
            this.pendingSceneModelRevision() ===
            pending.modelRevision
          ) {
            return;
          }
        }
      } finally {
        this.sceneWriteQueued = false;
      }
    });
  }

  private pendingSceneModelRevision(): number | undefined {
    return this.pendingScene?.modelRevision;
  }

  appendTrace(entry: McpToolTraceEntry): void {
    this.enqueue(async () => {
      await mkdir(join(this.directory, "trace"), {
        recursive: true,
      });
      await appendFile(
        join(this.directory, "trace", "tool-calls.jsonl"),
        `${JSON.stringify(entry)}\n`,
      );
    });
    this.archiveReferencedFiles(entry);
  }

  appendCodexEvent(line: string, stageId?: string): void {
    this.enqueue(async () => {
      const targets = [
        join(this.directory, "trace", "codex-events.jsonl"),
        ...(stageId
          ? [
              join(
                this.directory,
                "stages",
                safeSegment(stageId),
                "codex-events.jsonl",
              ),
            ]
          : []),
      ];
      await Promise.all(
        targets.map(async (target) => {
          await mkdir(dirname(target), { recursive: true });
          await appendFile(target, `${line.trim()}\n`);
        }),
      );
    });
  }

  appendCodexError(chunk: string, stageId?: string): void {
    this.enqueue(async () => {
      const targets = [
        join(this.directory, "trace", "codex-stderr.log"),
        ...(stageId
          ? [
              join(
                this.directory,
                "stages",
                safeSegment(stageId),
                "codex-stderr.log",
              ),
            ]
          : []),
      ];
      await Promise.all(
        targets.map(async (target) => {
          await mkdir(dirname(target), { recursive: true });
          await appendFile(target, chunk);
        }),
      );
    });
  }

  saveQaReport(report: ReconstructionQaReport): string {
    const path = join(
      this.directory,
      "qa",
      `round-${String(report.round).padStart(2, "0")}.json`,
    );
    this.enqueue(() =>
      this.atomicWrite(path, `${JSON.stringify(report, null, 2)}\n`),
    );
    return path;
  }

  savePicture(picture: CameraCapture): void {
    const imageName = `${safeSegment(picture.pictureId)}.png`;
    const annotatedName = `${safeSegment(picture.pictureId)}-annotated.png`;
    const { dataUrl, annotatedDataUrl, ...metadata } = picture;
    const archivedFiles: Record<string, string> = {
      image: join("captures", imageName),
    };
    if (annotatedDataUrl) {
      archivedFiles.annotatedImage = join(
        "captures",
        annotatedName,
      );
    }
    this.enqueue(async () => {
      await Promise.all([
        mkdir(join(this.directory, "captures"), {
          recursive: true,
        }),
        mkdir(join(this.directory, "pictures"), {
          recursive: true,
        }),
      ]);
      await writeFile(
        join(this.directory, "captures", imageName),
        pngBytes(dataUrl),
      );
      if (annotatedDataUrl) {
        await writeFile(
          join(this.directory, "captures", annotatedName),
          pngBytes(annotatedDataUrl),
        );
      }
      await writeFile(
        join(
          this.directory,
          "pictures",
          `${safeSegment(picture.pictureId)}.json`,
        ),
        `${JSON.stringify(
          {
            ...metadata,
            archivedFiles,
          },
          null,
          2,
        )}\n`,
      );
    });

    this.archiveFile(
      picture.geometry.scenePoints.path,
      join(
        "geometry",
        "scenes",
        basename(picture.geometry.scenePoints.path),
      ),
    );
    this.archiveFile(
      picture.geometry.visiblePoints.path,
      join(
        "geometry",
        "pictures",
        basename(picture.geometry.visiblePoints.path),
      ),
    );
    for (const mesh of picture.geometry.poissonMeshes ?? []) {
      if (mesh.path) {
        this.archiveFile(
          mesh.path,
          join(
            "meshes",
            safeSegment(mesh.id),
            basename(mesh.path),
          ),
        );
      }
    }
  }

  appendRegistrationReview(
    review: RegistrationReviewRecord,
  ): void {
    this.appendReview("registration.jsonl", review);
  }

  appendRelationshipReview(
    review: RelationshipReviewRecord,
  ): void {
    this.appendReview("relationships.jsonl", review);
  }

  archiveSourceFile(path: string): void {
    this.archiveFile(path, join("source", basename(path)));
  }

  async flush(): Promise<void> {
    do {
      this.queueSceneWrite();
      await this.queue;
    } while (this.pendingScene);
    await this.queue;
    if (this.lastError) {
      throw this.lastError;
    }
  }

  private appendReview(
    filename: string,
    review: RegistrationReviewRecord | RelationshipReviewRecord,
  ): void {
    this.enqueue(async () => {
      await mkdir(join(this.directory, "reviews"), {
        recursive: true,
      });
      await appendFile(
        join(this.directory, "reviews", filename),
        `${JSON.stringify(review)}\n`,
      );
    });
  }

  private portableDocument(
    document: BrowserSceneDocument,
  ): BrowserSceneDocument {
    const portable = structuredClone(document);
    for (const mesh of portable.scene.meshes) {
      const asset = mesh.reconstruction?.asset;
      if (!asset?.path) {
        continue;
      }
      const archivedPath = join(
        this.directory,
        "meshes",
        safeSegment(asset.id ?? mesh.id),
        basename(asset.path),
      );
      asset.path = archivedPath;
      asset.uri = pathToFileURL(archivedPath).href;
    }
    return portable;
  }

  private archiveReferencedFiles(value: unknown): void {
    const paths = new Set<string>();
    const visit = (candidate: unknown): void => {
      if (typeof candidate === "string") {
        if (isAbsolute(candidate)) {
          const resolved = resolve(candidate);
          const artifactRelative = relative(ARTIFACT_ROOT, resolved);
          if (
            artifactRelative !== ".." &&
            !artifactRelative.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
          ) {
            paths.add(resolved);
          }
        }
        return;
      }
      if (Array.isArray(candidate)) {
        candidate.forEach(visit);
        return;
      }
      if (candidate && typeof candidate === "object") {
        Object.values(candidate).forEach(visit);
      }
    };
    visit(value);
    for (const path of paths) {
      this.archiveFile(
        path,
        join("files", relative(ARTIFACT_ROOT, path)),
      );
    }
  }

  private archiveFile(source: string, relativeTarget: string): void {
    const target = join(this.directory, relativeTarget);
    if (this.archivedTargets.has(target)) {
      return;
    }
    this.archivedTargets.add(target);
    this.enqueue(async () => {
      try {
        const sourceStats = await stat(source).catch(() => undefined);
        if (!sourceStats?.isFile()) {
          this.archivedTargets.delete(target);
          return;
        }
        await mkdir(dirname(target), { recursive: true });
        try {
          await link(source, target);
          return;
        } catch (error) {
          if (errorCode(error) === "EEXIST") {
            return;
          }
          if (
            errorCode(error) !== "EXDEV" &&
            errorCode(error) !== "EPERM" &&
            errorCode(error) !== "EACCES"
          ) {
            throw error;
          }
        }
        try {
          await copyFile(source, target, constants.COPYFILE_EXCL);
        } catch (error) {
          if (errorCode(error) !== "EEXIST") {
            throw error;
          }
        }
      } catch (error) {
        this.archivedTargets.delete(target);
        throw error;
      }
    });
  }

  private async atomicWrite(path: string, contents: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    await writeFile(temporary, contents);
    await rename(temporary, path);
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue
      .then(task)
      .catch((error: unknown) => {
        this.lastError =
          error instanceof Error ? error : new Error(String(error));
        console.error(
          `[CADground archive] ${this.lastError.message}`,
        );
      });
  }
}
