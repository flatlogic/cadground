export const SCENE_POINT_RECORD_BYTES = 3 * 4 + 4 + 3;

export const scenePointPlyHeader = (pointCount: number): string =>
  `ply
format binary_little_endian 1.0
comment CADground coordinate_space scene
comment point_id is the stable loaded-cloud vertex index
element vertex ${pointCount}
property float x
property float y
property float z
property uint point_id
property uchar red
property uchar green
property uchar blue
end_header
`;
