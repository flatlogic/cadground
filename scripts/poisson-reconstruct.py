#!/usr/bin/env python3
"""Screened Poisson reconstruction for CADground."""

from __future__ import annotations

import argparse
import json
import math
import time
from pathlib import Path

import numpy as np
import open3d as o3d


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--source-point-count", required=True, type=int)
    parser.add_argument("--eligible-point-count", required=True, type=int)
    parser.add_argument("--depth", type=int, default=8)
    parser.add_argument("--target-faces", type=int, default=200_000)
    parser.add_argument(
        "--detail",
        choices=("draft", "standard", "high"),
        default="standard",
    )
    parser.add_argument("--trim-strength", type=float, default=0.35)
    parser.add_argument(
        "--boundary-mode",
        choices=("trim", "close"),
        default="trim",
    )
    parser.add_argument(
        "--boundary-padding",
        type=float,
        default=-1.0,
        help="World-space source-bounds padding; a negative value selects auto.",
    )
    return parser.parse_args()


def mesh_edge_counts(triangles: np.ndarray) -> tuple[int, int]:
    edges = np.sort(
        np.vstack(
            (
                triangles[:, [0, 1]],
                triangles[:, [1, 2]],
                triangles[:, [2, 0]],
            )
        ),
        axis=1,
    )
    _, counts = np.unique(edges, axis=0, return_counts=True)
    return int(np.count_nonzero(counts == 1)), int(np.count_nonzero(counts > 2))


def compact_mesh(
    vertices: np.ndarray,
    triangles: np.ndarray,
) -> tuple[np.ndarray, np.ndarray]:
    vertices = np.round(vertices.astype(np.float64), decimals=6)
    triangles = triangles.astype(np.int64)

    distinct = (
        (triangles[:, 0] != triangles[:, 1])
        & (triangles[:, 1] != triangles[:, 2])
        & (triangles[:, 0] != triangles[:, 2])
    )
    triangles = triangles[distinct]
    left = vertices[triangles[:, 1]] - vertices[triangles[:, 0]]
    right = vertices[triangles[:, 2]] - vertices[triangles[:, 0]]
    area_squared = np.einsum(
        "ij,ij->i",
        np.cross(left, right),
        np.cross(left, right),
    )
    triangles = triangles[area_squared > 1e-18]
    if triangles.size == 0:
        raise RuntimeError("Poisson reconstruction produced no usable faces.")

    used = np.unique(triangles.reshape(-1))
    remap = np.full(vertices.shape[0], -1, dtype=np.int64)
    remap[used] = np.arange(used.size, dtype=np.int64)
    return vertices[used], remap[triangles]


def point_distances(
    samples: np.ndarray,
    cloud: o3d.geometry.PointCloud,
) -> np.ndarray:
    if samples.shape[0] == 0:
        return np.empty(0, dtype=np.float64)
    query = o3d.geometry.PointCloud()
    query.points = o3d.utility.Vector3dVector(samples)
    return np.asarray(
        query.compute_point_cloud_distance(cloud),
        dtype=np.float64,
    )


def face_support_distances(
    vertices: np.ndarray,
    triangles: np.ndarray,
    cloud: o3d.geometry.PointCloud,
) -> np.ndarray:
    centroids = (
        vertices[triangles[:, 0]]
        + vertices[triangles[:, 1]]
        + vertices[triangles[:, 2]]
    ) / 3.0
    return point_distances(centroids, cloud)


def finite_bounds(vertices: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    if vertices.shape[0] == 0 or not np.isfinite(vertices).all():
        raise RuntimeError("Poisson reconstruction produced invalid vertices.")
    return np.min(vertices, axis=0), np.max(vertices, axis=0)


def bounds_payload(
    minimum: np.ndarray,
    maximum: np.ndarray,
) -> dict[str, list[float]]:
    return {
        "min": minimum.astype(float).tolist(),
        "max": maximum.astype(float).tolist(),
    }


def rounded_fraction(value: float) -> float:
    return float(np.clip(value, 0.0, 1.0))


def remove_small_components(
    mesh: o3d.geometry.TriangleMesh,
    cloud: o3d.geometry.PointCloud,
    support_distance: float,
    trim_strength: float,
) -> tuple[int, int, int]:
    labels, counts, _areas = mesh.cluster_connected_triangles()
    labels_array = np.asarray(labels, dtype=np.int64)
    counts_array = np.asarray(counts, dtype=np.int64)
    component_count = int(counts_array.size)
    if component_count <= 1:
        return component_count, component_count, 0

    vertices = np.asarray(mesh.vertices)
    triangles = np.asarray(mesh.triangles)
    support = (
        face_support_distances(vertices, triangles, cloud) <= support_distance
    )
    largest = int(np.max(counts_array))
    minimum_faces = max(
        12,
        int(math.ceil(largest * (0.001 + 0.009 * trim_strength))),
    )
    keep_components: list[int] = []
    for component_id, face_count in enumerate(counts_array):
        component_faces = labels_array == component_id
        supported_fraction = float(np.mean(support[component_faces]))
        if (
            int(face_count) >= minimum_faces
            or (int(face_count) >= 8 and supported_fraction >= 0.9)
        ):
            keep_components.append(component_id)

    if not keep_components:
        keep_components = [int(np.argmax(counts_array))]
    remove_mask = ~np.isin(labels_array, np.asarray(keep_components))
    mesh.remove_triangles_by_mask(remove_mask)
    mesh.remove_unreferenced_vertices()
    retained_count = len(keep_components)
    return component_count, retained_count, component_count - retained_count


def support_decision(
    boundary_mode: str,
    final_face_count: int,
    raw_escaped_fraction: float,
    output_escaped_fraction: float,
    raw_supported_fraction: float,
    output_supported_fraction: float,
    retained_fraction: float,
    removed_components: int,
) -> tuple[str, float, list[str]]:
    support_floor = 0.72 if boundary_mode == "trim" else 0.32
    support_reject = 0.4 if boundary_mode == "trim" else 0.12
    reasons: list[str] = []

    bounded_score = 1.0 - min(1.0, output_escaped_fraction * 100.0)
    support_score = output_supported_fraction
    retention_score = min(1.0, retained_fraction / 0.2)
    raw_escape_score = 1.0 - min(1.0, raw_escaped_fraction / 0.5)
    confidence = rounded_fraction(
        0.45 * support_score
        + 0.25 * bounded_score
        + 0.2 * retention_score
        + 0.1 * raw_escape_score
    )

    reject = False
    retry = False
    if final_face_count < 30:
        reject = True
        reasons.append("Fewer than 30 faces survived cleanup.")
    if output_escaped_fraction > 0.001:
        reject = True
        reasons.append("The cleaned mesh still escapes the padded source bounds.")
    if output_supported_fraction < support_reject:
        reject = True
        reasons.append(
            "Too little of the cleaned mesh is supported by nearby scan points."
        )
    if retained_fraction < 0.03:
        reject = True
        reasons.append("Cleanup retained less than 3% of the raw Poisson surface.")

    if not reject:
        if output_supported_fraction < support_floor:
            retry = True
            reasons.append(
                "Scan support is weak; retry with stronger trimming or a tighter region."
            )
        if retained_fraction < 0.1:
            retry = True
            reasons.append(
                "Cleanup removed over 90% of the raw surface; check the region and trim strength."
            )
        if raw_escaped_fraction > 0.35:
            retry = True
            reasons.append(
                "The raw Poisson surface ballooned far outside the source bounds before clipping."
            )

    if removed_components > 0:
        reasons.append(
            f"Removed {removed_components} small disconnected component"
            f"{'' if removed_components == 1 else 's'}."
        )
    if raw_supported_fraction < support_floor:
        reasons.append(
            "The raw reconstruction contained substantial unsupported surface."
        )

    if reject:
        return "reject", confidence, reasons
    if retry:
        return "retry", confidence, reasons
    if not reasons:
        reasons.append("The cleaned mesh is bounded and supported by the scan.")
    return "accept", confidence, reasons


def main() -> None:
    args = parse_args()
    started = time.perf_counter()
    if not 0.0 <= args.trim_strength <= 1.0:
        raise RuntimeError("Trim strength must be between 0 and 1.")
    if args.boundary_padding < 0.0 and args.boundary_padding != -1.0:
        raise RuntimeError("Boundary padding must be non-negative or -1 for auto.")

    raw = np.fromfile(args.input, dtype="<f4")
    if raw.size % 3 != 0:
        raise RuntimeError("The uploaded point buffer is not an XYZ float32 array.")
    points = raw.reshape((-1, 3)).astype(np.float64)
    points = points[np.isfinite(points).all(axis=1)]
    if points.shape[0] < 30:
        raise RuntimeError("At least 30 finite points are required.")

    cloud = o3d.geometry.PointCloud()
    cloud.points = o3d.utility.Vector3dVector(points)
    cloud.remove_duplicated_points()
    usable_points = len(cloud.points)
    if usable_points < 30:
        raise RuntimeError("At least 30 different points are required.")

    bounds = cloud.get_axis_aligned_bounding_box()
    diagonal = float(np.linalg.norm(bounds.get_extent()))
    if not math.isfinite(diagonal) or diagonal <= 0:
        raise RuntimeError("The point cloud has no measurable 3D extent.")

    distances = np.asarray(cloud.compute_nearest_neighbor_distance())
    positive_distances = distances[np.isfinite(distances) & (distances > 0)]
    if positive_distances.size == 0:
        raise RuntimeError("Could not estimate point spacing.")
    spacing = float(np.median(positive_distances))
    normal_radius = max(spacing * 8.0, diagonal / 512.0)
    support_distance = max(
        spacing * (6.0 - 3.0 * args.trim_strength),
        diagonal / 256.0,
    )
    boundary_padding = (
        max(spacing * 2.0, diagonal * 0.002)
        if args.boundary_padding < 0.0
        else float(args.boundary_padding)
    )
    source_min = np.asarray(bounds.min_bound, dtype=np.float64)
    source_max = np.asarray(bounds.max_bound, dtype=np.float64)
    padded_min = source_min - boundary_padding
    padded_max = source_max + boundary_padding

    cloud.estimate_normals(
        o3d.geometry.KDTreeSearchParamHybrid(
            radius=normal_radius,
            max_nn=60,
        )
    )
    orientation_neighbors = min(40, usable_points - 1)
    cloud.orient_normals_consistent_tangent_plane(orientation_neighbors)

    mesh, densities_vector = (
        o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(
            cloud,
            depth=args.depth,
            scale=1.05,
            linear_fit=False,
            n_threads=-1,
        )
    )
    mesh.remove_degenerate_triangles()
    mesh.remove_duplicated_triangles()
    raw_vertices = np.asarray(mesh.vertices)
    raw_triangles = np.asarray(mesh.triangles)
    densities = np.asarray(densities_vector, dtype=np.float64)
    raw_vertex_count = int(raw_vertices.shape[0])
    raw_face_count = int(raw_triangles.shape[0])
    if raw_face_count == 0:
        raise RuntimeError("Poisson reconstruction produced no triangles.")
    if densities.shape[0] != raw_vertex_count:
        raise RuntimeError("Poisson reconstruction returned invalid density data.")

    raw_min, raw_max = finite_bounds(raw_vertices)
    outside_vertices = np.any(
        (raw_vertices < padded_min) | (raw_vertices > padded_max),
        axis=1,
    )
    raw_escaped_fraction = float(np.mean(outside_vertices))
    raw_support_distances = face_support_distances(
        raw_vertices,
        raw_triangles,
        cloud,
    )
    raw_supported_faces = raw_support_distances <= support_distance
    raw_supported_fraction = float(np.mean(raw_supported_faces))

    bounds_faces = ~np.any(outside_vertices[raw_triangles], axis=1)
    after_bounds_face_count = int(np.count_nonzero(bounds_faces))

    density_quantile = (
        0.005 + 0.045 * args.trim_strength
        if args.boundary_mode == "trim"
        else 0.0
    )
    finite_densities = densities[np.isfinite(densities)]
    if finite_densities.size == 0:
        raise RuntimeError("Poisson reconstruction returned invalid densities.")
    density_threshold = float(
        np.quantile(finite_densities, density_quantile)
    )
    if args.boundary_mode == "trim":
        face_density = np.median(densities[raw_triangles], axis=1)
        density_supported_faces = face_density >= density_threshold
        retained_faces = (
            bounds_faces & raw_supported_faces & density_supported_faces
        )
    else:
        retained_faces = bounds_faces

    after_density_support_face_count = int(np.count_nonzero(retained_faces))
    if after_density_support_face_count == 0:
        raise RuntimeError(
            "Poisson cleanup removed every face. Retry with lower trim strength, "
            "close boundary mode, or a tighter region."
        )
    mesh.remove_triangles_by_mask(~retained_faces)
    mesh.remove_unreferenced_vertices()
    (
        component_count_before,
        component_count_after,
        removed_component_count,
    ) = remove_small_components(
        mesh,
        cloud,
        support_distance,
        args.trim_strength,
    )
    after_component_face_count = len(mesh.triangles)
    if after_component_face_count == 0:
        raise RuntimeError(
            "Poisson component cleanup removed every face. Select a tighter region."
        )

    if after_component_face_count > args.target_faces:
        mesh = mesh.simplify_quadric_decimation(
            target_number_of_triangles=args.target_faces,
            boundary_weight=1.0,
        )
        mesh.remove_degenerate_triangles()
        mesh.remove_duplicated_triangles()
        mesh.remove_duplicated_vertices()
        mesh.remove_unreferenced_vertices()

    vertices, triangles = compact_mesh(
        np.asarray(mesh.vertices),
        np.asarray(mesh.triangles),
    )
    output_min, output_max = finite_bounds(vertices)
    output_outside = np.any(
        (vertices < padded_min - 1e-6) | (vertices > padded_max + 1e-6),
        axis=1,
    )
    output_escaped_fraction = float(np.mean(output_outside))
    output_support_distances = face_support_distances(
        vertices,
        triangles,
        cloud,
    )
    output_supported_fraction = float(
        np.mean(output_support_distances <= support_distance)
    )
    retained_face_fraction = (
        float(after_component_face_count) / float(raw_face_count)
    )
    decision, confidence, reasons = support_decision(
        args.boundary_mode,
        int(triangles.shape[0]),
        raw_escaped_fraction,
        output_escaped_fraction,
        raw_supported_fraction,
        output_supported_fraction,
        retained_face_fraction,
        removed_component_count,
    )

    boundary_edges, non_manifold_edges = mesh_edge_counts(triangles)
    final_mesh = o3d.geometry.TriangleMesh(
        o3d.utility.Vector3dVector(vertices),
        o3d.utility.Vector3iVector(triangles.astype(np.int32)),
    )
    warnings = [
        "This is one non-semantic mesh; it does not identify separate objects.",
        "Self-intersections are not checked by this quick experiment, so a closed result is not proof of a watertight CAD solid.",
    ]
    if decision != "accept":
        warnings.append(f"Support gate says {decision}: {' '.join(reasons)}")
    if boundary_edges:
        warnings.append(
            f"The simplified mesh contains {boundary_edges} open boundary edges."
        )
    if non_manifold_edges:
        warnings.append(
            f"The simplified mesh contains {non_manifold_edges} non-manifold edges."
        )

    payload = {
        "method": "screened-poisson",
        "vertices": vertices.tolist(),
        "faces": triangles.tolist(),
        "statistics": {
            "sourcePointCount": args.source_point_count,
            "eligiblePointCount": args.eligible_point_count,
            "inputPointCount": int(raw.size // 3),
            "usablePointCount": usable_points,
            "estimatedPointSpacing": spacing,
            "depth": args.depth,
            "rawVertexCount": raw_vertex_count,
            "rawFaceCount": raw_face_count,
            "vertexCount": int(vertices.shape[0]),
            "faceCount": int(triangles.shape[0]),
            "boundaryEdgeCount": boundary_edges,
            "nonManifoldEdgeCount": non_manifold_edges,
            "edgeManifold": bool(
                final_mesh.is_edge_manifold(allow_boundary_edges=True)
            ),
            "vertexManifold": bool(final_mesh.is_vertex_manifold()),
            "controls": {
                "detail": args.detail,
                "trimStrength": args.trim_strength,
                "boundaryMode": args.boundary_mode,
                "boundaryPadding": boundary_padding,
                "depth": args.depth,
                "targetFaces": args.target_faces,
            },
            "elapsedSeconds": time.perf_counter() - started,
        },
        "supportReport": {
            "decision": decision,
            "accepted": decision == "accept",
            "confidence": confidence,
            "reasons": reasons,
            "sourceBounds": bounds_payload(source_min, source_max),
            "paddedBounds": bounds_payload(padded_min, padded_max),
            "rawBounds": bounds_payload(raw_min, raw_max),
            "outputBounds": bounds_payload(output_min, output_max),
            "bounds": {
                "padding": boundary_padding,
                "rawEscapedVertexFraction": raw_escaped_fraction,
                "outputEscapedVertexFraction": output_escaped_fraction,
            },
            "density": {
                "trimQuantile": density_quantile,
                "threshold": density_threshold,
            },
            "support": {
                "distance": support_distance,
                "rawSupportedFaceFraction": raw_supported_fraction,
                "outputSupportedFaceFraction": output_supported_fraction,
            },
            "cleanup": {
                "afterBoundsFaceCount": after_bounds_face_count,
                "afterDensitySupportFaceCount": (
                    after_density_support_face_count
                ),
                "afterComponentFaceCount": after_component_face_count,
                "retainedFaceFraction": retained_face_fraction,
                "componentCountBefore": component_count_before,
                "componentCountAfter": component_count_after,
                "removedComponentCount": removed_component_count,
            },
        },
        "warnings": warnings,
    }
    args.output.write_text(
        json.dumps(payload, separators=(",", ":")),
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
