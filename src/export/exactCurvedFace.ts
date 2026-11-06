import type { AnyShape } from "replicad";
import type { Geom_Surface } from "replicad-opencascadejs";
import { Euler, Vector3 } from "three";
import type { BsplineSurfaceParameters, SurfaceState } from "../core/types";
import { validateBsplineSurfaceParameters } from "../geometry/bsplineSurface";

export const exactCurvedFace = (
  replicad: typeof import("replicad"),
  surface: SurfaceState,
): AnyShape => {
  const oc = replicad.getOC();
  const [register, release] = replicad.localGC();
  const rotation = new Euler(
    (surface.frame.rotation[0] * Math.PI) / 180,
    (surface.frame.rotation[1] * Math.PI) / 180,
    (surface.frame.rotation[2] * Math.PI) / 180,
    "XYZ",
  );
  const origin = new Vector3().fromArray(surface.frame.origin);
  try {
    let geometry: Geom_Surface;
    if (surface.kind === "bspline") {
      const parameters = surface.parameters as BsplineSurfaceParameters;
      validateBsplineSurfaceParameters(parameters);
      const poles = register(
        new oc.NCollection_Array2_gp_Pnt(
          1,
          parameters.controlPoints.length,
          1,
          parameters.controlPoints[0]!.length,
        ),
      );
      for (const [u, row] of parameters.controlPoints.entries()) {
        for (const [v, control] of row.entries()) {
          const point = new Vector3()
            .fromArray(control)
            .applyEuler(rotation)
            .add(origin);
          poles.SetValue(
            u + 1,
            v + 1,
            register(new oc.gp_Pnt(point.x, point.y, point.z)),
          );
        }
      }
      // OpenCascade stores distinct knots and their multiplicities separately.
      const [uKnots, vKnots] = [parameters.knotsU, parameters.knotsV].map(
        (expanded) => {
          const values: number[] = [];
          const counts: number[] = [];
          for (const value of expanded) {
            if (values[values.length - 1] === value) {
              counts[counts.length - 1]! += 1;
            } else {
              values.push(value);
              counts.push(1);
            }
          }
          const knots = register(
            new oc.NCollection_Array1_double(1, values.length),
          );
          const multiplicities = register(
            new oc.NCollection_Array1_int(1, values.length),
          );
          for (const [index, value] of values.entries()) {
            knots.SetValue(index + 1, value);
            multiplicities.SetValue(index + 1, counts[index]!);
          }
          return { knots, multiplicities };
        },
      );
      geometry = register(
        new oc.Geom_BSplineSurface(
          poles,
          uKnots!.knots,
          vKnots!.knots,
          uKnots!.multiplicities,
          vKnots!.multiplicities,
          parameters.degreeU,
          parameters.degreeV,
          false,
          false,
        ),
      );
    } else if (surface.kind === "cylinder" || surface.kind === "sphere") {
      const z = new Vector3(0, 0, 1).applyEuler(rotation);
      const x = new Vector3(1, 0, 0).applyEuler(rotation);
      const axes = register(
        new oc.gp_Ax3(
          register(new oc.gp_Pnt(origin.x, origin.y, origin.z)),
          register(new oc.gp_Dir(z.x, z.y, z.z)),
          register(new oc.gp_Dir(x.x, x.y, x.z)),
        ),
      );
      const { radius } = surface.parameters as { radius: number };
      if (surface.kind === "cylinder") {
        geometry = register(new oc.Geom_CylindricalSurface(axes, radius));
      } else {
        geometry = register(new oc.Geom_SphericalSurface(axes, radius));
      }
    } else {
      throw new Error(`Unsupported curved surface kind: ${surface.kind}.`);
    }
    const builder = register(
      new oc.BRepBuilderAPI_MakeFace(
        geometry,
        ...surface.domain.u,
        ...surface.domain.v,
        1e-7,
      ),
    );
    if (!builder.IsDone()) {
      throw new Error(
        `OpenCascade could not construct the bounded face (${String(builder.Error())}).`,
      );
    }
    return replicad.cast(register(builder.Face()));
  } catch (error) {
    throw new Error(
      `Exact STEP export failed for "${surface.name}": ${String(error)}`,
      {
        cause: error,
      },
    );
  } finally {
    release();
  }
};
