#!/usr/bin/env python3

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import open3d as o3d
from scipy.spatial import cKDTree

from reconstruction_common import (
    load_selected_points,
    mesh_fit_error,
    read_request,
    split_mesh_components,
    write_result,
)


def prepared_cloud(points: np.ndarray, tolerance: float) -> tuple[o3d.geometry.PointCloud, int]:
    cloud = o3d.geometry.PointCloud(o3d.utility.Vector3dVector(points))
    maximum_points = 300_000
    if len(points) > maximum_points:
        extent = np.ptp(points, axis=0)
        diagonal = max(float(np.linalg.norm(extent)), 1e-9)
        voxel_size = diagonal / (maximum_points ** 0.5)
        for _ in range(12):
            downsampled = cloud.voxel_down_sample(voxel_size)
            if len(downsampled.points) <= maximum_points:
                cloud = downsampled
                break
            voxel_size *= 1.25
        if len(cloud.points) > maximum_points:
            raise ValueError(
                "PolyFit preprocessing could not reduce the cloud below 300,000 points."
            )

    prepared = np.asarray(cloud.points)
    diagonal = float(np.linalg.norm(np.ptp(prepared, axis=0)))
    radius = max(tolerance * 4, diagonal / 200, 1e-8)
    cloud.estimate_normals(
        o3d.geometry.KDTreeSearchParamHybrid(radius=radius, max_nn=50)
    )
    cloud.normalize_normals()
    normals = np.asarray(cloud.normals)
    if len(normals) != len(prepared) or not np.all(np.isfinite(normals)):
        raise ValueError("Open3D could not estimate finite normals for PolyFit.")
    return cloud, len(prepared)


def progress(phase: str, **values: object) -> None:
    print(
        "CADGROUND_PROGRESS "
        + json.dumps({"phase": phase, **values}, separators=(",", ":")),
        file=sys.stderr,
        flush=True,
    )


def weld_mesh(
    vertices: list[list[float]],
    faces: list[list[int]],
    tolerance: float,
) -> tuple[list[list[float]], list[list[int]]]:
    source = np.asarray(vertices, dtype=np.float64)
    parent = np.arange(len(source), dtype=np.int64)

    def root(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = int(parent[index])
        return index

    for left, right in cKDTree(source).query_pairs(tolerance):
        left_root = root(left)
        right_root = root(right)
        if left_root != right_root:
            parent[right_root] = left_root

    groups: dict[int, list[int]] = {}
    for index in range(len(source)):
        groups.setdefault(root(index), []).append(index)
    ordered_groups = sorted(groups.values(), key=min)
    mapping: dict[int, int] = {}
    welded_vertices: list[list[float]] = []
    for welded_index, group in enumerate(ordered_groups):
        welded_vertices.append(source[group].mean(axis=0).tolist())
        for source_index in group:
            mapping[source_index] = welded_index

    welded_faces: list[list[int]] = []
    seen_faces: set[frozenset[int]] = set()
    for face in faces:
        welded: list[int] = []
        for source_index in face:
            index = mapping[source_index]
            if not welded or welded[-1] != index:
                welded.append(index)
        if len(welded) > 1 and welded[0] == welded[-1]:
            welded.pop()
        key = frozenset(welded)
        if len(key) < 3 or key in seen_faces:
            continue
        seen_faces.add(key)
        welded_faces.append(welded)
    if not welded_faces:
        raise ValueError("PolyFit vertex welding removed every face.")
    return welded_vertices, welded_faces


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--binary", required=True)
    args = parser.parse_args()

    started = time.perf_counter()
    request = read_request(args.request)
    points, selection = load_selected_points(args.input, request)
    progress("selection-complete", **selection)
    tolerance = float(request["distanceTolerance"])
    complexity = float(request.get("complexityWeight", 0.2))
    maximum_faces = int(request.get("maximumFaces", 0))
    maximum_meshes = request.get("maximumMeshes")
    if not os.path.isfile(args.binary) or not os.access(args.binary, os.X_OK):
        raise ValueError(
            "The CGAL PolyFit worker is not executable. Run `npm run setup:reconstruction`."
        )

    cloud, prepared_count = prepared_cloud(points, tolerance)
    progress(
        "preprocessing-complete",
        preparedPointCount=prepared_count,
        distanceTolerance=tolerance,
    )
    output_path = Path(args.output)
    prepared_path = output_path.with_suffix(".polyfit-input.ply")
    raw_result_path = output_path.with_suffix(".polyfit-raw.json")
    if not o3d.io.write_point_cloud(
        str(prepared_path),
        cloud,
        write_ascii=False,
        compressed=False,
        print_progress=False,
    ):
        raise ValueError("Open3D could not write the prepared PolyFit point cloud.")
    progress("optimization-worker-starting")

    completed = subprocess.run(
        [
            args.binary,
            str(prepared_path),
            str(raw_result_path),
            str(tolerance),
            str(maximum_faces),
            str(complexity),
        ],
        cwd=str(Path(args.binary).resolve().parent),
        check=False,
    )
    if completed.returncode != 0:
        raise SystemExit(completed.returncode)
    progress("optimization-worker-complete")
    with open(raw_result_path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if (
        not isinstance(raw, dict)
        or not isinstance(raw.get("vertices"), list)
        or not isinstance(raw.get("faces"), list)
        or not raw["vertices"]
        or not raw["faces"]
    ):
        raise ValueError("The CGAL PolyFit worker returned an invalid mesh.")

    raw_vertex_count = len(raw["vertices"])
    raw_face_count = len(raw["faces"])
    diagonal = float(np.linalg.norm(np.ptp(np.asarray(raw["vertices"]), axis=0)))
    welded_vertices, welded_faces = weld_mesh(
        raw["vertices"],
        raw["faces"],
        max(tolerance * 1e-4, diagonal * 1e-9, 1e-10),
    )
    meshes, component_count = split_mesh_components(
        welded_vertices,
        welded_faces,
        int(maximum_meshes) if maximum_meshes is not None else None,
    )
    if not meshes:
        raise ValueError("PolyFit returned no connected mesh components.")
    kept_face_count = sum(len(mesh["faces"]) for mesh in meshes)
    if maximum_faces and kept_face_count > maximum_faces:
        raise ValueError(
            f"PolyFit returned {kept_face_count} faces, exceeding max_faces={maximum_faces}."
        )
    fitting_error = mesh_fit_error(points, meshes)
    progress(
        "fit-evaluation-complete",
        rms=fitting_error["rms"],
        maximumAcceptedRms=tolerance * 3,
    )
    if fitting_error["rms"] > tolerance * 3:
        raise ValueError(
            f"PolyFit RMS {fitting_error['rms']:.6g} m exceeds "
            f"3 × distance_tolerance ({tolerance * 3:.6g} m). "
            "No CAD mesh was returned."
        )
    progress(
        "postprocessing-complete",
        rawVertexCount=raw_vertex_count,
        rawFaceCount=raw_face_count,
        weldedVertexCount=len(welded_vertices),
        weldedFaceCount=len(welded_faces),
        meshCount=len(meshes),
        keptFaceCount=kept_face_count,
    )

    warnings = []
    if len(meshes) < component_count:
        warnings.append(
            f"Kept the {len(meshes)} largest of {component_count} connected mesh components."
        )
    result = {
        "method": "polyfit",
        "meshes": meshes,
        "fittingError": fitting_error,
        "statistics": {
            **selection,
            **raw.get("statistics", {}),
            "preparedPointCount": prepared_count,
            "rawVertexCount": raw_vertex_count,
            "rawFaceCount": raw_face_count,
            "weldedVertexCount": len(welded_vertices),
            "weldedFaceCount": len(welded_faces),
            "meshCount": len(meshes),
            "componentCount": component_count,
            "vertexCount": sum(len(mesh["vertices"]) for mesh in meshes),
            "faceCount": kept_face_count,
            "elapsedSeconds": time.perf_counter() - started,
        },
        "warnings": warnings,
    }
    write_result(args.output, result)
    progress("result-written", elapsedSeconds=result["statistics"]["elapsedSeconds"])


if __name__ == "__main__":
    main()
