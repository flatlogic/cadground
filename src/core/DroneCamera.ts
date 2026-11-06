import { Matrix4, Quaternion, Vector3 } from "three";
import type {
  CameraPictureOptions,
  CameraMove,
  CameraRotation,
  DroneSnapshot,
  FocusBounds,
  QuaternionTuple,
  RenderedCameraCapture,
  Vec3,
} from "./types";

interface FrameBoundsOptions {
  verticalFieldOfViewDegrees?: number;
  aspectRatio?: number;
  padding?: number;
}

type CaptureHandler = (options: CameraPictureOptions) =>
  | RenderedCameraCapture
  | Promise<RenderedCameraCapture>;

const toVector = ([x, y, z]: Vec3): Vector3 => new Vector3(x, y, z);
const toTuple = (value: Vector3): Vec3 => [value.x, value.y, value.z];
const toQuaternionTuple = (value: Quaternion): QuaternionTuple => [
  value.x,
  value.y,
  value.z,
  value.w,
];

export class DroneCamera {
  private readonly initialPosition: Vector3;
  private readonly initialOrientation: Quaternion;
  private readonly onChange: () => void;
  private positionValue: Vector3;
  private orientationValue: Quaternion;
  private captureHandler?: CaptureHandler;

  constructor(
    position: Vec3,
    lookAt: Vec3,
    onChange: () => void,
    up: Vec3 = [0, 0, 1],
  ) {
    this.onChange = onChange;
    this.positionValue = toVector(position);
    this.orientationValue = DroneCamera.lookAtQuaternion(
      this.positionValue,
      toVector(lookAt),
      toVector(up),
    );
    this.initialPosition = this.positionValue.clone();
    this.initialOrientation = this.orientationValue.clone();
  }

  get position(): Vec3 {
    return toTuple(this.positionValue);
  }

  get orientation(): QuaternionTuple {
    return toQuaternionTuple(this.orientationValue);
  }

  move({ forward = 0, right = 0, up = 0 }: CameraMove): DroneSnapshot {
    this.assertFinite([forward, right, up]);

    this.positionValue
      .addScaledVector(this.forwardVector(), forward)
      .addScaledVector(this.rightVector(), right)
      .addScaledVector(this.upVector(), up);
    this.onChange();
    return this.snapshot();
  }

  rotate({
    yaw = 0,
    pitch = 0,
    roll = 0,
  }: CameraRotation): DroneSnapshot {
    this.assertFinite([yaw, pitch, roll]);
    const radians = Math.PI / 180;

    this.rotateAround(this.upVector(), yaw * radians);
    this.rotateAround(this.rightVector(), pitch * radians);
    this.rotateAround(this.forwardVector(), roll * radians);
    this.orientationValue.normalize();
    this.onChange();
    return this.snapshot();
  }

  lookAt(target: Vec3): DroneSnapshot {
    const targetVector = toVector(target);
    if (targetVector.distanceToSquared(this.positionValue) < 1e-12) {
      throw new Error("The camera cannot look at its own position.");
    }

    this.orientationValue.copy(
      DroneCamera.lookAtQuaternion(
        this.positionValue,
        targetVector,
        new Vector3(0, 0, 1),
      ),
    );
    this.onChange();
    return this.snapshot();
  }

  frameBounds(
    bounds: FocusBounds,
    {
      verticalFieldOfViewDegrees = 55,
      aspectRatio = 16 / 9,
      padding = 1.18,
    }: FrameBoundsOptions = {},
  ): DroneSnapshot {
    this.assertFinite([
      ...bounds.min,
      ...bounds.max,
      verticalFieldOfViewDegrees,
      aspectRatio,
      padding,
    ]);
    if (
      bounds.min.some(
        (minimum, index) => minimum >= bounds.max[index]!,
      )
    ) {
      throw new Error("Frame bounds minima must be below their maxima.");
    }
    if (
      verticalFieldOfViewDegrees <= 0 ||
      verticalFieldOfViewDegrees >= 179
    ) {
      throw new Error("Camera field of view must be between 0 and 179 degrees.");
    }
    if (aspectRatio <= 0 || padding < 1) {
      throw new Error(
        "Camera framing requires a positive aspect ratio and padding of at least 1.",
      );
    }

    const minimum = toVector(bounds.min);
    const maximum = toVector(bounds.max);
    const points: Vec3[] = [];
    for (const x of [minimum.x, maximum.x]) {
      for (const y of [minimum.y, maximum.y]) {
        for (const z of [minimum.z, maximum.z]) {
          points.push([x, y, z]);
        }
      }
    }
    return this.framePoints(points, {
      verticalFieldOfViewDegrees,
      aspectRatio,
      padding,
    });
  }

  framePoints(
    points: readonly Vec3[],
    {
      verticalFieldOfViewDegrees = 55,
      aspectRatio = 16 / 9,
      padding = 1.18,
    }: FrameBoundsOptions = {},
  ): DroneSnapshot {
    if (points.length === 0) {
      throw new Error("Camera framing requires at least one point.");
    }
    this.assertFinite([
      ...points.flat(),
      verticalFieldOfViewDegrees,
      aspectRatio,
      padding,
    ]);
    const vectors = points.map(toVector);
    const center = vectors
      .reduce(
        (total, point) => total.add(point),
        new Vector3(),
      )
      .multiplyScalar(1 / vectors.length);
    const forward = this.forwardVector();
    const right = this.rightVector();
    const up = this.upVector();
    const verticalTangent = Math.tan(
      (verticalFieldOfViewDegrees * Math.PI) / 360,
    );
    const horizontalTangent = verticalTangent * aspectRatio;
    let distance = 0;

    for (const point of vectors) {
      const offset = point.clone().sub(center);
      const depthOffset = offset.dot(forward);
      distance = Math.max(
        distance,
        (Math.abs(offset.dot(right)) * padding) /
          horizontalTangent -
          depthOffset,
        (Math.abs(offset.dot(up)) * padding) /
          verticalTangent -
          depthOffset,
        -depthOffset + 0.05,
      );
    }

    this.positionValue.copy(center).addScaledVector(forward, -distance);
    this.onChange();
    return this.snapshot();
  }

  reset(): DroneSnapshot {
    this.positionValue.copy(this.initialPosition);
    this.orientationValue.copy(this.initialOrientation);
    this.onChange();
    return this.snapshot();
  }

  restore(snapshot: DroneSnapshot): DroneSnapshot {
    this.assertFinite([
      ...snapshot.position,
      ...snapshot.orientation,
    ]);
    const orientation = new Quaternion(...snapshot.orientation);
    if (orientation.lengthSq() < 1e-12) {
      throw new Error("Camera orientation must be a non-zero quaternion.");
    }
    if (Math.abs(orientation.lengthSq() - 1) > 1e-9) {
      orientation.normalize();
    }

    this.positionValue.fromArray(snapshot.position);
    this.orientationValue.copy(orientation);
    this.onChange();
    return this.snapshot();
  }

  setCaptureHandler(handler: CaptureHandler): void {
    this.captureHandler = handler;
  }

  async takePicture(
    options: CameraPictureOptions = {},
  ): Promise<RenderedCameraCapture> {
    if (!this.captureHandler) {
      throw new Error("No camera renderer has been attached.");
    }
    return this.captureHandler(options);
  }

  snapshot(): DroneSnapshot {
    return {
      position: toTuple(this.positionValue),
      orientation: toQuaternionTuple(this.orientationValue),
      forward: toTuple(this.forwardVector()),
      right: toTuple(this.rightVector()),
      up: toTuple(this.upVector()),
    };
  }

  private forwardVector(): Vector3 {
    return new Vector3(0, 0, -1).applyQuaternion(this.orientationValue);
  }

  private rightVector(): Vector3 {
    return new Vector3(1, 0, 0).applyQuaternion(this.orientationValue);
  }

  private upVector(): Vector3 {
    return new Vector3(0, 1, 0).applyQuaternion(this.orientationValue);
  }

  private rotateAround(axis: Vector3, angle: number): void {
    if (angle === 0) {
      return;
    }
    const delta = new Quaternion().setFromAxisAngle(axis.normalize(), angle);
    this.orientationValue.premultiply(delta);
  }

  private assertFinite(values: number[]): void {
    if (!values.every(Number.isFinite)) {
      throw new Error("Camera movement and rotation values must be finite.");
    }
  }

  private static lookAtQuaternion(
    position: Vector3,
    target: Vector3,
    up: Vector3,
  ): Quaternion {
    const matrix = new Matrix4().lookAt(position, target, up);
    return new Quaternion().setFromRotationMatrix(matrix);
  }
}
