#!/usr/bin/env python3

import argparse
import math
import time

import numpy as np
import open3d as o3d
from scipy.interpolate import BSpline

from reconstruction_common import (
    load_selected_points,
    read_request,
    write_result,
)


def clamped_knots(control_count: int, degree: int) -> np.ndarray:
    interior_count = control_count - degree - 1
    if interior_count <= 0:
        interior = np.empty(0, dtype=np.float64)
    else:
        interior = np.arange(1, interior_count + 1, dtype=np.float64)
        interior /= interior_count + 1
    return np.concatenate(
        [
            np.zeros(degree + 1, dtype=np.float64),
            interior,
            np.ones(degree + 1, dtype=np.float64),
        ]
    )


def stable_axis(axis: np.ndarray) -> np.ndarray:
    largest = int(np.argmax(np.abs(axis)))
    if axis[largest] < 0:
        return -axis
    return axis


def parameterize(points: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    origin = points.mean(axis=0)
    centered = points - origin
    _, singular_values, vectors = np.linalg.svd(centered, full_matrices=False)
    if len(singular_values) < 2 or singular_values[1] <= 1e-12:
        raise ValueError("The selected points do not define a two-dimensional surface.")
    u_axis = stable_axis(vectors[0])
    v_axis = stable_axis(vectors[1])
    if np.dot(np.cross(u_axis, v_axis), vectors[2]) < 0:
        v_axis = -v_axis
    projected = np.column_stack([centered @ u_axis, centered @ v_axis])
    minimum = projected.min(axis=0)
    maximum = projected.max(axis=0)
    span = maximum - minimum
    if np.any(span <= 1e-12):
        raise ValueError("The selected surface has a degenerate parameter extent.")
    parameters = (projected - minimum) / span
    return origin, parameters[:, 0], parameters[:, 1]


def basis_matrix(
    u: np.ndarray,
    v: np.ndarray,
    knots_u: np.ndarray,
    knots_v: np.ndarray,
    degree_u: int,
    degree_v: int,
) -> np.ndarray:
    basis_u = BSpline.design_matrix(u, knots_u, degree_u).toarray()
    basis_v = BSpline.design_matrix(v, knots_v, degree_v).toarray()
    return np.einsum("ij,ik->ijk", basis_u, basis_v).reshape(len(u), -1)


def evaluate_grid(
    controls: np.ndarray,
    knots_u: np.ndarray,
    knots_v: np.ndarray,
    degree_u: int,
    degree_v: int,
    segments_u: int,
    segments_v: int,
) -> tuple[np.ndarray, np.ndarray]:
    u_values = np.linspace(0.0, 1.0, segments_u + 1)
    v_values = np.linspace(0.0, 1.0, segments_v + 1)
    basis_u = BSpline.design_matrix(u_values, knots_u, degree_u).toarray()
    basis_v = BSpline.design_matrix(v_values, knots_v, degree_v).toarray()
    vertices = np.einsum("ui,vj,ijc->uvc", basis_u, basis_v, controls).reshape(-1, 3)
    triangles: list[list[int]] = []
    row = segments_v + 1
    for u_index in range(segments_u):
        for v_index in range(segments_v):
            lower_left = u_index * row + v_index
            upper_left = (u_index + 1) * row + v_index
            triangles.append([lower_left, upper_left, upper_left + 1])
            triangles.append([lower_left, upper_left + 1, lower_left + 1])
    return vertices, np.asarray(triangles, dtype=np.int32)


def residual_statistics(
    points: np.ndarray,
    vertices: np.ndarray,
    triangles: np.ndarray,
    tolerance: float,
) -> dict:
    scene = o3d.t.geometry.RaycastingScene()
    mesh = o3d.t.geometry.TriangleMesh(
        o3d.core.Tensor(vertices.astype(np.float32)),
        o3d.core.Tensor(triangles),
    )
    scene.add_triangles(mesh)
    distances = scene.compute_distance(
        o3d.core.Tensor(points.astype(np.float32))
    ).numpy().astype(np.float64)
    if len(distances) == 0 or not np.all(np.isfinite(distances)):
        raise ValueError("Could not calculate B-spline fitting residuals.")
    within = int(np.count_nonzero(distances <= tolerance))
    return {
        "count": int(len(distances)),
        "rms": float(math.sqrt(float(np.mean(np.square(distances))))),
        "mean": float(np.mean(distances)),
        "median": float(np.median(distances)),
        "p95": float(np.quantile(distances, 0.95)),
        "max": float(np.max(distances)),
        "withinToleranceCount": within,
        "withinToleranceFraction": float(within / len(distances)),
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    started = time.perf_counter()
    request = read_request(args.request)
    points, selection = load_selected_points(args.input, request)
    grid = request.get("controlGrid")
    if (
        not isinstance(grid, list)
        or len(grid) != 2
        or any(type(count) is not int or count < 4 or count > 32 for count in grid)
    ):
        raise ValueError("controlGrid must contain two integers from 4 to 32.")
    tolerance = request.get("tolerance")
    if not isinstance(tolerance, (int, float)) or not math.isfinite(tolerance) or tolerance <= 0:
        raise ValueError("tolerance must be a finite positive number.")
    u_count, v_count = grid
    degree_u = min(3, u_count - 1)
    degree_v = min(3, v_count - 1)
    knots_u = clamped_knots(u_count, degree_u)
    knots_v = clamped_knots(v_count, degree_v)

    origin, u, v = parameterize(points)
    design = basis_matrix(u, v, knots_u, knots_v, degree_u, degree_v)
    if len(points) < design.shape[1]:
        raise ValueError(
            f"The {u_count}×{v_count} control grid needs at least {design.shape[1]} points; only {len(points)} are eligible."
        )
    controls_flat, _, rank, _ = np.linalg.lstsq(
        design,
        points - origin,
        rcond=None,
    )
    if rank < design.shape[1]:
        raise ValueError(
            f"The requested control grid is underconstrained: rank {rank} of {design.shape[1]}."
        )
    controls = controls_flat.reshape(u_count, v_count, 3)
    segments_u = max(48, u_count * 8)
    segments_v = max(48, v_count * 8)
    local_vertices, triangles = evaluate_grid(
        controls,
        knots_u,
        knots_v,
        degree_u,
        degree_v,
        segments_u,
        segments_v,
    )
    residuals = residual_statistics(
        points,
        local_vertices + origin,
        triangles,
        float(tolerance),
    )
    accepted = residuals["p95"] <= tolerance
    write_result(
        args.output,
        {
            "method": "bspline",
            "accepted": accepted,
            "surface": {
                "frame": {
                    "origin": origin.tolist(),
                    "rotation": [0.0, 0.0, 0.0],
                },
                "parameters": {
                    "degreeU": degree_u,
                    "degreeV": degree_v,
                    "knotsU": knots_u.tolist(),
                    "knotsV": knots_v.tolist(),
                    "controlPoints": controls.tolist(),
                },
                "domain": {"u": [0.0, 1.0], "v": [0.0, 1.0]},
            },
            "residuals": residuals,
            "statistics": {
                **selection,
                "controlGrid": grid,
                "degree": [degree_u, degree_v],
                "designRank": int(rank),
                "iterations": 1,
                "elapsedSeconds": time.perf_counter() - started,
            },
        },
    )


if __name__ == "__main__":
    main()
