#!/usr/bin/env python3

import argparse
import itertools
import time

import numpy as np
from scipy.optimize import least_squares
from scipy.spatial import cKDTree

from reconstruction_common import (
    BOX_FACES,
    load_selected_points,
    mesh_fit_error,
    minimum_obb,
    read_request,
    write_result,
)


def validate_topology(specification: dict) -> tuple[int, list[list[int]]]:
    vertex_count = specification["vertexCount"]
    faces = specification["faces"]
    if not isinstance(vertex_count, int) or vertex_count < 4:
        raise ValueError("Each fixed topology needs at least four vertices.")
    if not isinstance(faces, list) or not faces:
        raise ValueError("Each fixed topology needs at least one face.")

    used: set[int] = set()
    for face in faces:
        if not isinstance(face, list) or len(face) < 3:
            raise ValueError("Every fixed-topology face needs at least three vertices.")
        if len(set(face)) != len(face):
            raise ValueError("A fixed-topology face cannot repeat a vertex.")
        for vertex in face:
            if not isinstance(vertex, int) or vertex < 0 or vertex >= vertex_count:
                raise ValueError(
                    f"Face vertex {vertex} is outside 0..{vertex_count - 1}."
                )
            used.add(vertex)
    if len(used) != vertex_count:
        raise ValueError("Every fixed-topology vertex must be used by a face.")
    return vertex_count, faces


def cube_vertex_mapping(faces: list[list[int]]) -> tuple[int, ...] | None:
    if len(faces) != 6 or any(len(face) != 4 for face in faces):
        return None
    requested = {frozenset(face) for face in faces}
    canonical = [frozenset(face) for face in BOX_FACES]
    for mapping in itertools.permutations(range(8)):
        mapped = {
            frozenset(mapping[index] for index in face)
            for face in canonical
        }
        if mapped == requested:
            return mapping
    return None


def initial_vertices(
    specifications: list[dict],
    points: np.ndarray,
) -> list[np.ndarray]:
    supplied = [specification.get("initialVertices") for specification in specifications]
    if all(vertices is not None for vertices in supplied):
        return [np.asarray(vertices, dtype=np.float64) for vertices in supplied]
    if len(specifications) != 1:
        raise ValueError(
            "initial_vertices is required for every mesh when fitting more than one mesh."
        )

    specification = specifications[0]
    mapping = cube_vertex_mapping(specification["faces"])
    if mapping is None or specification["vertexCount"] != 8:
        raise ValueError(
            "initial_vertices may be omitted only for one eight-vertex, six-quad box topology."
        )
    box_vertices, _, _, _ = minimum_obb(points)
    vertices = np.empty((8, 3), dtype=np.float64)
    for canonical_index, requested_index in enumerate(mapping):
        vertices[requested_index] = box_vertices[canonical_index]
    return [vertices]


def face_plane(vertices: np.ndarray, face: list[int]) -> tuple[np.ndarray, float]:
    face_vertices = vertices[face]
    center = face_vertices.mean(axis=0)
    _, _, vectors = np.linalg.svd(face_vertices - center, full_matrices=False)
    normal = vectors[-1]
    length = np.linalg.norm(normal)
    if length <= 1e-12:
        raise ValueError("A fixed-topology face is degenerate.")
    normal = normal / length
    return normal, float(center @ normal)


def estimated_spacing(points: np.ndarray) -> float:
    sampled = points
    if len(points) > 5_000:
        indices = np.linspace(0, len(points) - 1, 5_000, dtype=np.int64)
        sampled = points[indices]
    distances, _ = cKDTree(sampled).query(sampled, k=2)
    positive = distances[:, 1][distances[:, 1] > 1e-12]
    if len(positive) == 0:
        extent = np.linalg.norm(np.ptp(points, axis=0))
        return max(extent * 1e-6, 1e-9)
    return float(np.median(positive))


def tangent_basis(normal: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    reference = (
        np.asarray([1.0, 0.0, 0.0])
        if abs(normal[0]) < 0.8
        else np.asarray([0.0, 1.0, 0.0])
    )
    first = np.cross(normal, reference)
    first /= np.linalg.norm(first)
    second = np.cross(normal, first)
    return first, second


def robust_plane(
    points: np.ndarray,
    previous_normal: np.ndarray,
    spacing: float,
) -> tuple[np.ndarray, float]:
    sampled = points
    if len(points) > 4_000:
        indices = np.linspace(0, len(points) - 1, 4_000, dtype=np.int64)
        sampled = points[indices]

    center = sampled.mean(axis=0)
    _, _, vectors = np.linalg.svd(sampled - center, full_matrices=False)
    starting_normal = vectors[-1]
    if starting_normal @ previous_normal < 0:
        starting_normal *= -1
    first, second = tangent_basis(starting_normal)

    def normal_for(parameters: np.ndarray) -> np.ndarray:
        normal = (
            starting_normal
            + parameters[0] * first
            + parameters[1] * second
        )
        return normal / np.linalg.norm(normal)

    def residual(parameters: np.ndarray) -> np.ndarray:
        normal = normal_for(parameters)
        return sampled @ normal - parameters[2]

    fitted = least_squares(
        residual,
        np.asarray([0.0, 0.0, float(np.median(sampled @ starting_normal))]),
        loss="soft_l1",
        f_scale=max(spacing * 2, 1e-9),
        max_nfev=100,
    )
    if not fitted.success:
        raise ValueError(f"Robust face-plane fitting failed: {fitted.message}")
    normal = normal_for(fitted.x)
    return normal, float(fitted.x[2])


def partition_points(
    points: np.ndarray,
    vertices: list[np.ndarray],
    faces: list[list[list[int]]],
) -> list[np.ndarray]:
    if len(vertices) == 1:
        return [points]
    distances: list[np.ndarray] = []
    for mesh_vertices, mesh_faces in zip(vertices, faces, strict=True):
        planes = [face_plane(mesh_vertices, face) for face in mesh_faces]
        mesh_distance = np.min(
            np.column_stack(
                [np.abs(points @ normal - offset) for normal, offset in planes]
            ),
            axis=1,
        )
        distances.append(mesh_distance)
    assignments = np.argmin(np.column_stack(distances), axis=1)
    partitions = [points[assignments == index] for index in range(len(vertices))]
    for index, partition in enumerate(partitions):
        if len(partition) < 4 * len(faces[index]):
            raise ValueError(
                f"Mesh {index + 1} received too few cloud points from its initial placement."
            )
    return partitions


def fit_mesh(
    points: np.ndarray,
    initial: np.ndarray,
    faces: list[list[int]],
) -> tuple[np.ndarray, int, list[int]]:
    spacing = estimated_spacing(points)
    vertices = initial.copy()
    incident_faces: list[list[int]] = [[] for _ in vertices]
    for face_index, face in enumerate(faces):
        for vertex in face:
            incident_faces[vertex].append(face_index)
    for vertex, incident in enumerate(incident_faces):
        if len(incident) < 3:
            raise ValueError(
                f"Vertex {vertex} has fewer than three incident faces and is not fully constrained."
            )

    support_counts: list[int] = []
    for iteration in range(20):
        current_planes = [face_plane(vertices, face) for face in faces]
        distances = np.column_stack(
            [
                np.abs(points @ normal - offset)
                for normal, offset in current_planes
            ]
        )
        nearest_distances = np.min(distances, axis=1)
        tie_tolerance = max(spacing * 0.01, 1e-9)
        fitted_planes: list[tuple[np.ndarray, float]] = []
        support_counts = []
        for face_index, (normal, _) in enumerate(current_planes):
            support = points[
                distances[:, face_index] <= nearest_distances + tie_tolerance
            ]
            if len(support) < 3:
                raise ValueError(
                    f"Face {face_index} has fewer than three supporting cloud points."
                )
            fitted_planes.append(robust_plane(support, normal, spacing))
            support_counts.append(len(support))

        updated = np.empty_like(vertices)
        for vertex_index, incident in enumerate(incident_faces):
            normals = np.asarray(
                [fitted_planes[index][0] for index in incident],
                dtype=np.float64,
            )
            offsets = np.asarray(
                [fitted_planes[index][1] for index in incident],
                dtype=np.float64,
            )
            if np.linalg.matrix_rank(normals, tol=1e-8) < 3:
                raise ValueError(
                    f"Vertex {vertex_index} incident face planes do not define one 3D point."
                )
            updated[vertex_index] = np.linalg.lstsq(
                normals,
                offsets,
                rcond=None,
            )[0]

        change = float(np.max(np.linalg.norm(updated - vertices, axis=1)))
        vertices = updated
        if change <= max(spacing * 0.01, 1e-8):
            return vertices, iteration + 1, support_counts
    return vertices, 20, support_counts


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    started = time.perf_counter()
    request = read_request(args.request)
    points, selection = load_selected_points(args.input, request)
    specifications = request.get("meshes")
    if not isinstance(specifications, list) or not specifications:
        raise ValueError("The fixed-topology request contains no mesh topology.")

    topologies: list[list[list[int]]] = []
    for specification in specifications:
        vertex_count, faces = validate_topology(specification)
        supplied = specification.get("initialVertices")
        if supplied is not None:
            vertices = np.asarray(supplied, dtype=np.float64)
            if vertices.shape != (vertex_count, 3):
                raise ValueError(
                    "initial_vertices must contain exactly vertex_count XYZ points."
                )
            if not np.all(np.isfinite(vertices)):
                raise ValueError("initial_vertices contains non-finite coordinates.")
        topologies.append(faces)

    initials = initial_vertices(specifications, points)
    initial_meshes = [
        {"vertices": vertices.tolist(), "faces": faces}
        for vertices, faces in zip(initials, topologies, strict=True)
    ]
    partitions = partition_points(points, initials, topologies)

    meshes: list[dict] = []
    iteration_counts: list[int] = []
    support_counts: list[list[int]] = []
    for partition, vertices, faces in zip(
        partitions,
        initials,
        topologies,
        strict=True,
    ):
        fitted, iterations, support = fit_mesh(partition, vertices, faces)
        meshes.append({"vertices": fitted.tolist(), "faces": faces})
        iteration_counts.append(iterations)
        support_counts.append(support)

    result = {
        "method": "fixed-topology",
        "meshes": meshes,
        "initialFittingError": mesh_fit_error(points, initial_meshes),
        "fittingError": mesh_fit_error(points, meshes),
        "statistics": {
            **selection,
            "meshCount": len(meshes),
            "vertexCount": sum(len(mesh["vertices"]) for mesh in meshes),
            "faceCount": sum(len(mesh["faces"]) for mesh in meshes),
            "iterations": iteration_counts,
            "faceSupportPointCounts": support_counts,
            "elapsedSeconds": time.perf_counter() - started,
        },
    }
    write_result(args.output, result)


if __name__ == "__main__":
    main()
