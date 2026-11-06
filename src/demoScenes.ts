import catalog from "./demoCatalog.json" with { type: "json" };
import type { PointCloudTransform } from "./clouds/loadPointCloud";

export interface DemoSceneDefinition {
  id: string;
  title: string;
  name: string;
  format: string;
  description: string;
  previewUrl: string;
  url?: string;
  previewSourceUrl?: string;
  licenseNoticeUrl?: string;
  conversionManifestUrl?: string;
  credit?: string;
  downloadArchive?: string;
  category?: string;
  transform?: PointCloudTransform;
  progressivePointCloud?: DemoProgressivePointCloudSource;
}

export type DemoProgressivePointCloudSource =
  | {
      kind: "las";
      path: string;
      sourcePointCount: number;
      sourceOrigin: [number, number, number];
    }
  | {
      kind: "nested-zpc";
      archivePath: string;
      zpcEntry: string;
      tileCount: number;
      sourcePointCount: number;
      sourceOrigin: [number, number, number];
    };

export const DEMO_SCENES = catalog.featured as readonly DemoSceneDefinition[];
export const ADDITIONAL_DEMO_SCENES = catalog.additional as readonly DemoSceneDefinition[];
const LEGACY_DEMO_SCENES = catalog.legacy as readonly DemoSceneDefinition[];

export const demoSceneById = (
  id: string,
): DemoSceneDefinition | undefined =>
  DEMO_SCENES.find((scene) => scene.id === id) ??
  ADDITIONAL_DEMO_SCENES.find((scene) => scene.id === id) ??
  LEGACY_DEMO_SCENES.find((scene) => scene.id === id);
