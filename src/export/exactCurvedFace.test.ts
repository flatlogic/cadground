import type { Face } from "replicad";
import { Euler, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { BrowserSceneDocument } from "../bridge/protocol";
import { CadgroundEngine } from "../core/CadgroundEngine";
import type {
  BsplineSurfaceParameters,
  SurfaceKind,
  SurfaceState,
  Vec3,
} from "../core/types";
import { evaluateBsplineSurface } from "../geometry/bsplineSurface";
import { exportCadScene } from "./cadExport";

const documentWithSurface = (
  kind: SurfaceKind,
  patch: Parameters<CadgroundEngine["addSurface"]>[1] = {},
): BrowserSceneDocument => {
  const engine = new CadgroundEngine();
  engine.addSurface(kind, {
    name: `Exact ${kind}`,
    frame: { origin: [1.2, -2.5, 3.8], rotation: [23, 31, -42] },
    ...patch,
  });
  return {
    source: { kind: "builtin", id: "cube" },
    scene: {
      ...engine.snapshot(),
      coordinates: { units: "meters", handedness: "right", upAxis: "Z" },
      pointCloud: {
        name: "Reference cloud",
        pointCount: 8,
        centroid: [0, 0, 0],
        volume: {
          kind: "obb",
          center: [0, 0, 0],
          halfExtents: [1, 1, 1],
          axes: [
            [1, 0, 0],
            [0, 1, 0],
            [0, 0, 1],
          ],
        },
      },
    },
  };
};

const inspectRoundTrip = async (
  document: BrowserSceneDocument,
  check: (face: Face, contents: string) => void,
): Promise<void> => {
  const exported = await exportCadScene(document, "step");
  const contents = new TextDecoder().decode(exported.bytes);
  expect(contents).toContain("SI_UNIT(.MILLI.,.METRE.)");
  const replicad = await import("replicad");
  const oc = replicad.getOC();
  // Explicitly read in millimeters, independently of the exporter's meter model.
  oc.Interface_Static.SetCVal("xstep.cascade.unit", "MM");
  const [register, release] = replicad.localGC();
  try {
    const shape = register(
      await replicad.importSTEP(new Blob([exported.bytes.slice().buffer])),
    );
    const faces = shape.faces.map(register);
    expect(faces).toHaveLength(1);
    const validator = register(new oc.BRepCheck_Analyzer(shape.wrapped, true));
    expect(validator.IsValid()).toBe(true);
    check(faces[0]!, contents);
  } finally {
    release();
  }
};

const worldMillimeters = (point: Vec3, surface: SurfaceState): Vec3 => {
  const rotation = new Euler(
    (surface.frame.rotation[0] * Math.PI) / 180,
    (surface.frame.rotation[1] * Math.PI) / 180,
    (surface.frame.rotation[2] * Math.PI) / 180,
    "XYZ",
  );
  return new Vector3()
    .fromArray(point)
    .applyEuler(rotation)
    .add(new Vector3().fromArray(surface.frame.origin))
    .multiplyScalar(1_000)
    .toArray();
};

const expectSurfaceSamples = (face: Face, surface: SurfaceState): void => {
  for (const uFraction of [0, 0.37, 1]) {
    for (const vFraction of [0, 0.63, 1]) {
      const u =
        surface.domain.u[0] +
        uFraction * (surface.domain.u[1] - surface.domain.u[0]);
      const v =
        surface.domain.v[0] +
        vFraction * (surface.domain.v[1] - surface.domain.v[0]);
      let local: Vec3;
      const { radius } = surface.parameters as { radius: number };
      if (surface.kind === "bspline") {
        local = evaluateBsplineSurface(
          surface.parameters as BsplineSurfaceParameters,
          u,
          v,
        );
      } else if (surface.kind === "cylinder") {
        local = [radius * Math.cos(u), radius * Math.sin(u), v];
      } else {
        local = [
          radius * Math.cos(u) * Math.cos(v),
          radius * Math.sin(u) * Math.cos(v),
          radius * Math.sin(v),
        ];
      }
      const expected = worldMillimeters(local, surface);
      const point = face.pointOnSurface(uFraction, vFraction);
      try {
        const actual = point.toTuple();
        for (let axis = 0; axis < 3; axis += 1) {
          expect(actual[axis]).toBeCloseTo(expected[axis]!, 6);
        }
      } finally {
        point.delete();
      }
    }
  }
};

const bsplineParameters = (): BsplineSurfaceParameters => ({
  degreeU: 3,
  degreeV: 2,
  knotsU: [-1, -1, -1, -1, 0.2, 0.2, 2, 2, 2, 2],
  knotsV: [2, 2, 2, 3.7, 5, 5, 5],
  controlPoints: Array.from({ length: 6 }, (_, u) =>
    Array.from({ length: 4 }, (_, v): Vec3 => [
      u * 0.3,
      v * 0.45,
      0.12 * u * u + 0.09 * u * v - 0.2 * v * v,
    ]),
  ),
});

describe("exact curved STEP export", () => {
  it.each(["cylinder", "sphere"] as const)(
    "preserves a rotated, translated and trimmed %s as one exact face",
    async (kind) => {
      const document = documentWithSurface(kind, {
        parameters: { radius: 0.65 },
        domain: {
          u: [-0.6, 1.9],
          v: kind === "cylinder" ? [-0.7, 1.8] : [-0.9, 0.65],
        },
      });
      await inspectRoundTrip(document, (face, contents) => {
        expect(contents).toContain(`Exact ${kind}`);
        expect(contents.match(/ADVANCED_FACE/g)).toHaveLength(1);
        expect(contents).toContain(
          kind === "cylinder" ? "CYLINDRICAL_SURFACE" : "SPHERICAL_SURFACE",
        );
        expect(contents).not.toContain("= PLANE(");
        expectSurfaceSamples(face, document.scene.surfaces[0]!);
      });
    },
  );

  it.each(["cylinder", "sphere"] as const)(
    "preserves a full %s with its seam and pole topology",
    async (kind) => {
      const surfaceDomain = {
        u: [-Math.PI, Math.PI] as [number, number],
        v: (kind === "cylinder" ? [-1, 2] : [-Math.PI / 2, Math.PI / 2]) as [
          number,
          number,
        ],
      };
      const document = documentWithSurface(kind, {
        parameters: { radius: 0.65 },
        domain: surfaceDomain,
      });
      const replicad = await import("replicad");
      await inspectRoundTrip(document, (face) => {
        expectSurfaceSamples(face, document.scene.surfaces[0]!);
        const area =
          kind === "cylinder"
            ? 2 * Math.PI * 0.65 * 3
            : 4 * Math.PI * 0.65 ** 2;
        expect(replicad.measureArea(face)).toBeCloseTo(area * 1_000_000, 3);
      });
    },
  );

  it.each(["cylinder", "sphere"] as const)(
    "preserves a %s patch crossing the angular seam",
    async (kind) => {
      const document = documentWithSurface(kind, {
        domain: { u: [5.4, 6.8], v: [-0.4, 0.7] },
      });
      await inspectRoundTrip(document, (face) =>
        expectSurfaceSamples(face, document.scene.surfaces[0]!),
      );
    },
  );

  it("preserves a trimmed B-spline's degrees, repeated knots, control grid and frame", async () => {
    const parameters = bsplineParameters();
    const document = documentWithSurface("bspline", {
      parameters,
      domain: { u: [-0.5, 1.8], v: [2.3, 4.8] },
    });
    const replicad = await import("replicad");
    await inspectRoundTrip(document, (face, contents) => {
      expect(contents.match(/ADVANCED_FACE/g)).toHaveLength(1);
      expect(contents).toContain("B_SPLINE_SURFACE_WITH_KNOTS");
      expect(contents).not.toContain("= PLANE(");
      const bounds = face.UVBounds;
      expect(bounds.uMin).toBeCloseTo(-0.5, 10);
      expect(bounds.uMax).toBeCloseTo(1.8, 10);
      expect(bounds.vMin).toBeCloseTo(2.3, 10);
      expect(bounds.vMax).toBeCloseTo(4.8, 10);
      expectSurfaceSamples(face, document.scene.surfaces[0]!);
      const [register, release] = replicad.localGC();
      try {
        const adaptor = register(
          new (replicad.getOC().BRepAdaptor_Surface)(face.wrapped, true),
        );
        const spline = register(adaptor.BSpline());
        expect([spline.UDegree(), spline.VDegree()]).toEqual([3, 2]);
        expect([spline.NbUPoles(), spline.NbVPoles()]).toEqual([6, 4]);
        const knotsU: number[] = [];
        const knotsV: number[] = [];
        for (let index = 1; index <= spline.NbUKnots(); index += 1) {
          knotsU.push(
            ...Array(spline.UMultiplicity(index)).fill(spline.UKnot(index)),
          );
        }
        for (let index = 1; index <= spline.NbVKnots(); index += 1) {
          knotsV.push(
            ...Array(spline.VMultiplicity(index)).fill(spline.VKnot(index)),
          );
        }
        expect(knotsU).toEqual(parameters.knotsU);
        expect(knotsV).toEqual(parameters.knotsV);
        for (const [u, row] of parameters.controlPoints.entries()) {
          for (const [v, control] of row.entries()) {
            const pole = register(spline.Pole(u + 1, v + 1));
            const expected = worldMillimeters(
              control,
              document.scene.surfaces[0]!,
            );
            [pole.X(), pole.Y(), pole.Z()].forEach((value, axis) => {
              expect(value).toBeCloseTo(expected[axis]!, 6);
            });
          }
        }
      } finally {
        release();
      }
    });
  });

  it("preserves geometry with unclamped B-spline knots", async () => {
    const parameters = bsplineParameters();
    parameters.knotsU = [-3, -2, -1, 0, 1, 2, 3, 4, 5, 6];
    parameters.knotsV = [0, 1, 2, 3, 4, 5, 6];
    const document = documentWithSurface("bspline", {
      parameters,
      domain: { u: [0.1, 2.7], v: [2.2, 3.8] },
    });
    await inspectRoundTrip(document, (face) =>
      expectSurfaceSamples(face, document.scene.surfaces[0]!),
    );
  });

  it("keeps CAD meshes faceted, excludes reference meshes and retains tessellated STL", async () => {
    const document = documentWithSurface("cylinder");
    const engine = new CadgroundEngine();
    const vertices: Vec3[] = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ];
    engine.addMesh(vertices, [[0, 1, 2]], "CAD triangle");
    engine.addMesh(vertices, [[0, 1, 2]], "Reference triangle", true);
    document.scene.meshes = engine.snapshot().meshes;
    const step = await exportCadScene(document, "step");
    const contents = new TextDecoder().decode(step.bytes);
    expect(contents).toContain("CYLINDRICAL_SURFACE");
    expect(contents).toContain("CAD triangle");
    expect(contents).not.toContain("Reference triangle");
    expect(contents.match(/ADVANCED_FACE/g)).toHaveLength(2);
    expect(contents.match(/= PLANE\(/g)).toHaveLength(1);
    const stl = await exportCadScene(document, "stl");
    const view = new DataView(
      stl.bytes.buffer,
      stl.bytes.byteOffset,
      stl.bytes.byteLength,
    );
    expect(view.getUint32(80, true)).toBe(129);
  });

  it("reports an invalid spline by name without silently exporting facets", async () => {
    const document = documentWithSurface("bspline");
    const parameters = document.scene.surfaces[0]!
      .parameters as BsplineSurfaceParameters;
    parameters.knotsU.pop();
    await expect(exportCadScene(document, "step")).rejects.toThrow(
      'Exact STEP export failed for "Exact bspline"',
    );
    await inspectRoundTrip(documentWithSurface("sphere"), (face) => {
      expect(face.geomType).toBe("SPHERE");
    });
  });
});
