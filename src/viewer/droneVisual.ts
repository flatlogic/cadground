import {
  BufferGeometry,
  CylinderGeometry,
  ExtrudeGeometry,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Shape,
  Vector2,
  Vector3,
} from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

// Approved all-orange Delta geometry, in the design's original units.
// Keep it procedural so every drone is available synchronously and offline.
const ROTOR_RADIUS = 62;
const ROTOR_WIDTH = 13.6;
const ROTOR_HEIGHT = 9.2;
const ROTOR_FILLET = 1.85;
const ARM_RADIUS = 144;
const DELTA_WIDTH = 2 * (ARM_RADIUS * Math.sin(2 * Math.PI / 3) + ROTOR_RADIUS + ROTOR_WIDTH / 2);
const MODEL_SCALE = 1.256 / DELTA_WIDTH; // Preserve the previous drone's width.

function rotorGeometry(mark: number): BufferGeometry {
  const perimeter: Array<[number, number, number, number]> = [];
  for (let corner = 0; corner < 4; corner++) {
    const cx = (corner === 0 || corner === 3 ? 1 : -1) * (ROTOR_WIDTH / 2 - ROTOR_FILLET);
    const cy = (corner < 2 ? 1 : -1) * (ROTOR_HEIGHT / 2 - ROTOR_FILLET);
    for (let step = 0; step <= 8; step++) {
      const angle = (corner + step / 8) * Math.PI / 2;
      perimeter.push([
        cx + ROTOR_FILLET * Math.cos(angle),
        cy + ROTOR_FILLET * Math.sin(angle),
        Math.cos(angle),
        Math.sin(angle),
      ]);
    }
  }

  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const count = perimeter.length;
  for (let step = 0; step < 360; step++) {
    const angle = (mark - 73 / 2 + step) * Math.PI / 180;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (const [x, y, nx, ny] of perimeter) {
      positions.push((ROTOR_RADIUS + x) * cos, y, -(ROTOR_RADIUS + x) * sin);
      normals.push(nx * cos, ny, -nx * sin);
    }
    for (let edge = 0; edge < count; edge++) {
      const next = (step + 1) % 360;
      const nextEdge = (edge + 1) % count;
      const a = step * count + edge;
      const b = next * count + edge;
      const c = next * count + nextEdge;
      const d = step * count + nextEdge;
      indices.push(a, b, c, a, c, d);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  return geometry;
}

function plateGeometry(radius: number, thickness: number, bevel: number): ExtrudeGeometry {
  const corners = [0, 1, 2].map((index) => {
    const angle = 2 * Math.PI * index / 3;
    return new Vector2(radius * Math.sin(angle), radius * Math.cos(angle));
  });
  const shape = new Shape();
  for (let index = 0; index < 3; index++) {
    const corner = corners[index]!;
    const before = corner.clone().lerp(corners[(index + 2) % 3]!, 0.19);
    const after = corner.clone().lerp(corners[(index + 1) % 3]!, 0.19);
    if (index === 0) {
      shape.moveTo(before.x, before.y);
    } else {
      shape.lineTo(before.x, before.y);
    }
    shape.quadraticCurveTo(corner.x, corner.y, after.x, after.y);
  }
  shape.closePath();
  const geometry = new ExtrudeGeometry(shape, {
    depth: thickness - bevel * 2,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 5,
    curveSegments: 26,
    steps: 1,
  });
  geometry.translate(0, 0, -thickness / 2 + bevel);
  return geometry;
}

export function createDroneVisual(id: string): Group {
  const group = new Group();
  group.name = id;
  const model = new Group();
  model.name = "Delta";
  // The design is Y-up with its scanner facing +Z; cameras look down -Z.
  // Rotate only the artwork, leaving the camera's pose and helper scale intact.
  model.rotation.y = Math.PI;
  model.scale.setScalar(MODEL_SCALE);
  group.add(model);

  const shell = new MeshStandardMaterial({ color: 0xff9d3d, roughness: 0.48, metalness: 0.08 });
  const graphite = new MeshStandardMaterial({ color: 0x556577, roughness: 0.48, metalness: 0.08 });
  const carbon = new MeshStandardMaterial({ color: 0x344153, roughness: 0.48, metalness: 0.08 });
  const scanner = new MeshBasicMaterial({ color: 0x03d7dc });

  for (const side of [0, 1, -1]) {
    const angle = side * 2 * Math.PI / 3;
    const center = new Vector3(ARM_RADIUS * Math.sin(angle), 3, -ARM_RADIUS * Math.cos(angle));
    const start = center.clone().multiplyScalar(0.41);
    const end = center.clone().multiplyScalar(0.60);
    start.y = end.y = center.y;
    const arm = new Mesh(new RoundedBoxGeometry(25, 7.8, start.distanceTo(end) + 2, 3, 7.8 * 0.15), graphite);
    arm.name = "Beam";
    arm.up.set(0, 1, 0); // CADground's world default is Z-up; the design is Y-up.
    arm.position.copy(start).lerp(end, 0.5);
    arm.lookAt(end);
    model.add(arm);

    const rotor = new Mesh(rotorGeometry(90 - 120 * side), shell);
    rotor.name = "Circular rotor";
    rotor.position.copy(center);
    model.add(rotor);
  }

  for (const [name, radius, y, thickness, bevel, material] of [
    ["Keel", 81, -10, 17, 5, graphite],
    ["Scan band", 85, 0, 6, 1, carbon],
    ["Shell", 85, 11, 18, 4, shell],
  ] as const) {
    const plate = new Mesh(plateGeometry(radius, thickness, bevel), material);
    plate.name = name;
    plate.position.y = y;
    plate.rotation.x = -Math.PI / 2;
    model.add(plate);
  }

  const emitter = new Mesh(new RoundedBoxGeometry(55, 4, 3.8, 3, 1.9), scanner);
  emitter.name = "Emitter";
  emitter.position.set(0, -0.4, 44);
  model.add(emitter);

  const mark = new Group();
  mark.name = "Open frame";
  mark.position.y = 20;
  const radius = 14.5;
  const dx = 0.84 * radius;
  const a = new Vector3(0, 0, -radius);
  const b = new Vector3(-dx, 0, -radius / 2);
  const c = new Vector3(-dx, 0, radius / 2);
  const e = new Vector3(0, 0, radius);
  const f = new Vector3(dx, 0, radius / 2);
  const g = new Vector3(dx, 0, -radius / 2);
  const origin = new Vector3();
  for (const [start, end] of [[g, a], [a, b], [b, c], [c, e], [e, f], [b, origin], [g, origin], [origin, e]] as const) {
    const direction = end.clone().sub(start);
    const bar = new Mesh(new CylinderGeometry(1.34, 1.34, direction.length() + 0.6, 10), carbon);
    bar.name = "Mark";
    bar.position.copy(start).lerp(end, 0.5);
    bar.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), direction.normalize());
    mark.add(bar);
  }
  model.add(mark);

  const direction = new Line(
    new BufferGeometry().setFromPoints([
      new Vector3(0, 0, -0.44),
      new Vector3(0, 0, -1.2),
    ]),
    new LineBasicMaterial({ color: 0x176f8c, transparent: true, opacity: 0.75 }),
  );
  direction.name = "Heading";
  group.add(direction);
  // Helpers are visible in the overview, never in the agent's scan pictures.
  group.traverse((child) => child.layers.set(1));
  return group;
}
