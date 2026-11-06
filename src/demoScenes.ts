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

export const DEMO_SCENES: readonly DemoSceneDefinition[] = [
  {
    id: "drone-roof-inspection",
    title: "Roof inspection",
    category: "Roof survey",
    name: "Roof inspection · GLB scan",
    format: "GLB · 188K triangles",
    description: "A roof captured by theFlyingAnt during a drone inspection.",
    previewUrl: "/demo-previews/drone-roof-inspection.webp",
    url: "/scenes/25_public_scans/drone-roof-inspection/mesh.glb",
    licenseNoticeUrl: "/scenes/25_public_scans/drone-roof-inspection/LICENSE.txt",
    credit: "Mario Lyubenov · CC BY 4.0",
  },
  {
    id: "scaniverse-room",
    category: "Interior",
    title: "Scaniverse room",
    name: "Scaniverse room · PLY",
    format: "PLY · 681K points",
    description: "A bathroom captured with LiDAR by Scaniverse.",
    previewUrl: "/demo-previews/scaniverse-room.webp",
    url: "/scenes/14_scaniverse_room/scaniverse-model 62.ply",
    licenseNoticeUrl: "/scenes/14_scaniverse_room/LICENSE.txt",
    credit: "Scaniverse · CC BY-SA 4.0",
  },
  {
    id: "transmission-tower-22",
    category: "Power infrastructure",
    title: "Transmission tower 22",
    name: "Transmission tower 22 · mesh + points",
    format: "Optional download · GLB + 52.29M survey points",
    description: "Inspect the power tower with its aligned survey points and textured mesh.",
    previewUrl: "/demo-previews/transmission-tower-22.webp",
    url: "/scenes/22_transmission_tower/transmission-tower.mesh.glb",
    transform: {
      sourceUpAxis: "Z",
    },
    previewSourceUrl: "/scenes/26_optelos_demos/transmission-tower-22/source/transmission-tower-22.copc.laz",
    conversionManifestUrl: "/scenes/26_optelos_demos/transmission-tower-22/manifest.json",
    licenseNoticeUrl: "/scenes/26_optelos_demos/NOTICE.txt",
    credit: "Optelos · used with permission",
    progressivePointCloud: {
      kind: "las",
      path: "scenes/26_optelos_demos/transmission-tower-22/source/transmission-tower-22.copc.laz",
      sourcePointCount: 52_294_655,
      sourceOrigin: [557797.4922, 4393911.4365, 191.6851153],
    },
  },
];

// Generated geometry used by existing saved scenes and test fixtures.
const GENERATED_SCENES: readonly DemoSceneDefinition[] = [
  {
    id: "demo",
    title: "Sphere + pedestal",
    name: "Demo sphere + pedestal",
    format: "Generated point cloud",
    description: "A quick introduction to selecting and reconstructing surfaces.",
    previewUrl: "/demo-previews/demo.webp",
  },
  {
    id: "gabled-building",
    category: "Architecture",
    title: "Gabled house",
    name: "Gabled house · PLY",
    format: "PLY · 18K points",
    description: "A small house with flat walls and a pitched roof.",
    previewUrl: "/demo-previews/gabled-building.webp",
    url: "/scenes/10_gabled_building/gabled-building.ply",
  },
];

export const demoSceneById = (id: string): DemoSceneDefinition | undefined =>
  DEMO_SCENES.find((scene) => scene.id === id) ??
  GENERATED_SCENES.find((scene) => scene.id === id);
