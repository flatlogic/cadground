import { Euler, MathUtils, Quaternion } from "three";
import type { Vec3 } from "../core/types";

/** The same world-axis order as the STEP kernel's successive X, Y and Z rotations. */
export function modelRotation([x, y, z]: Vec3): Quaternion {
  return new Quaternion().setFromEuler(new Euler(
    MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z), "ZYX",
  ));
}
