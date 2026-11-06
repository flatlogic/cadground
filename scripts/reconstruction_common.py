#!/usr/bin/env python3

import json
import math
from pathlib import Path

import numpy as np
import open3d as o3d


BOX_SIGNS = np.asarray(
    [
        [-1.0, -1.0, -1.0],
        [1.0, -1.0, -1.0],
        [1.0, 1.0, -1.0],
        [-1.0, 1.0, -1.0],
        [-1.0, -1.0, 1.0],
        [1.0, -1.0, 1.0],
        [1.0, 1.0, 1.0],
        [-1.0, 1.0, 1.0],
    ],
    dtype=np.float64,
)

BOX_FACES = [
    [0, 3, 2, 1],
    [4, 5, 6, 7],
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
]


def read_request(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as handle:
        request = json.load(handle)
    if not isinstance(request, dict):
        raise ValueError("The reconstruction request must be a JSON object.")
    return request


def write_result(path: str, value: dict) -> None:
    output = Path(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    with open(output, "w", encoding="utf-8") as handle:
        json.dump(value, handle, separators=(",", ":"))


def points_inside_obb(points: np.ndarray, volume: dict) -> np.ndarray:
    center = np.asarray(volume["center"], dtype=np.float64)
    axes = np.asarray(volume["axes"], dtype=np.float64)
    half_extents = np.asarray(volume["halfExtents"], dtype=np.float64)
    local = (points - center) @ axes.T
    return np.all(
        np.abs(local) <= half_extents + 1e-9,
        axis=1,
    )


def load_selected_points(input_path: str, request: dict) -> tuple[np.ndarray, dict]:
    cloud = o3d.io.read_point_cloud(input_path)
    points = np.asarray(cloud.points, dtype=np.float64)
    if points.ndim != 2 or points.shape[1] != 3 or len(points) == 0:
        raise ValueError(f"No XYZ points could be read from {input_path}.")
    if not np.all(np.isfinite(points)):
        raise ValueError("The source point cloud contains non-finite coordinates.")

    source_count = len(points)
    point_ids = request.get("pointIds")
    if point_ids is None:
        point_mask = np.ones(source_count, dtype=bool)
        requested_point_count = source_count
    else:
        if (
            not isinstance(point_ids, list)
            or len(point_ids) < 4
            or any(type(point_id) is not int for point_id in point_ids)
            or len(set(point_ids)) != len(point_ids)
            or min(point_ids) < 0
            or max(point_ids) >= source_count
        ):
            raise ValueError(
                "pointIds must contain at least four unique source point IDs."
            )
        point_mask = np.zeros(source_count, dtype=bool)
        point_mask[np.asarray(point_ids, dtype=np.int64)] = True
        requested_point_count = len(point_ids)
    volume = request.get("volume")
    volume_mask = (
        points_inside_obb(points, volume)
        if volume is not None
        else np.ones(source_count, dtype=bool)
    )
    scope_mask = point_mask & volume_mask
    inside_scope_count = int(np.count_nonzero(scope_mask))
    eligible_mask = scope_mask.copy()
    for exclusion in request.get("exclusions", []):
        eligible_mask &= ~points_inside_obb(points, exclusion)
    selected = points[eligible_mask]
    if len(selected) < 4:
        raise ValueError(
            "The selected point cloud contains fewer than four eligible points."
        )

    return selected, {
        "sourcePointCount": source_count,
        "requestedPointCount": requested_point_count,
        "insideScopePointCount": inside_scope_count,
        "eligiblePointCount": len(selected),
        "excludedPointCount": inside_scope_count - len(selected),
    }


def minimum_obb(points: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, bool]:
    cloud = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(points))
    robust = False
    try:
        box = cloud.get_minimal_oriented_bounding_box(robust=False)
    except RuntimeError:
        robust = True
        box = cloud.get_minimal_oriented_bounding_box(robust=True)

    rotation = np.asarray(box.R, dtype=np.float64)
    if np.linalg.det(rotation) < 0:
        rotation[:, 2] *= -1
    projected = points @ rotation
    minimum = projected.min(axis=0)
    maximum = projected.max(axis=0)
    half_extents = (maximum - minimum) / 2
    if np.any(half_extents <= 1e-12):
        raise ValueError(
            "A three-dimensional oriented box cannot be fitted to degenerate points."
        )
    center = ((minimum + maximum) / 2) @ rotation.T
    vertices = center + (BOX_SIGNS * half_extents) @ rotation.T
    return vertices, rotation, half_extents, robust


def triangulate_faces(faces: list[list[int]]) -> np.ndarray:
    triangles: list[list[int]] = []
    for face in faces:
        for index in range(1, len(face) - 1):
            triangles.append([face[0], face[index], face[index + 1]])
    if not triangles:
        raise ValueError("The mesh contains no triangulatable faces.")
    return np.asarray(triangles, dtype=np.int32)


def mesh_fit_error(
    points: np.ndarray,
    meshes: list[dict],
    sample_limit: int = 100_000,
) -> dict:
    scene = o3d.t.geometry.RaycastingScene()
    for mesh in meshes:
        vertices = np.asarray(mesh["vertices"], dtype=np.float32)
        triangles = triangulate_faces(mesh["faces"])
        tensor_mesh = o3d.t.geometry.TriangleMesh(
            o3d.core.Tensor(vertices),
            o3d.core.Tensor(triangles),
        )
        scene.add_triangles(tensor_mesh)

    sampled = points
    if len(points) > sample_limit:
        indices = np.linspace(0, len(points) - 1, sample_limit, dtype=np.int64)
        sampled = points[indices]
    distances = scene.compute_distance(
        o3d.core.Tensor(sampled.astype(np.float32))
    ).numpy()
    if len(distances) == 0 or not np.all(np.isfinite(distances)):
        raise ValueError("Could not calculate point-to-mesh fitting error.")
    return {
        "sampleCount": len(distances),
        "rms": float(math.sqrt(float(np.mean(np.square(distances))))),
        "mean": float(np.mean(distances)),
        "median": float(np.median(distances)),
        "max": float(np.max(distances)),
    }


def mesh_surface_area(vertices: np.ndarray, faces: list[list[int]]) -> float:
    area = 0.0
    for face in faces:
        origin = vertices[face[0]]
        for index in range(1, len(face) - 1):
            left = vertices[face[index]] - origin
            right = vertices[face[index + 1]] - origin
            area += float(np.linalg.norm(np.cross(left, right)) / 2)
    return area


def split_mesh_components(
    vertices: list[list[float]],
    faces: list[list[int]],
    maximum_components: int | None,
) -> tuple[list[dict], int]:
    edge_faces: dict[tuple[int, int], list[int]] = {}
    for face_index, face in enumerate(faces):
        for index, left in enumerate(face):
            right = face[(index + 1) % len(face)]
            edge = (min(left, right), max(left, right))
            edge_faces.setdefault(edge, []).append(face_index)

    adjacency: list[set[int]] = [set() for _ in faces]
    for incident in edge_faces.values():
        for left in incident:
            adjacency[left].update(right for right in incident if right != left)

    remaining = set(range(len(faces)))
    components: list[list[int]] = []
    while remaining:
        seed = min(remaining)
        stack = [seed]
        remaining.remove(seed)
        component: list[int] = []
        while stack:
            face_index = stack.pop()
            component.append(face_index)
            neighbors = adjacency[face_index] & remaining
            remaining.difference_update(neighbors)
            stack.extend(sorted(neighbors, reverse=True))
        components.append(component)

    source_vertices = np.asarray(vertices, dtype=np.float64)
    components.sort(
        key=lambda component: mesh_surface_area(
            source_vertices,
            [faces[index] for index in component],
        ),
        reverse=True,
    )
    original_count = len(components)
    if maximum_components is not None:
        components = components[:maximum_components]

    meshes: list[dict] = []
    for component in components:
        component_faces = [faces[index] for index in component]
        used = sorted({vertex for face in component_faces for vertex in face})
        reindex = {source: target for target, source in enumerate(used)}
        meshes.append(
            {
                "vertices": [vertices[index] for index in used],
                "faces": [
                    [reindex[index] for index in face]
                    for face in component_faces
                ],
            }
        )
    return meshes, original_count
