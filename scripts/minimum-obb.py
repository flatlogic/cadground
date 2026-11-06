#!/usr/bin/env python3

import argparse
import time

from reconstruction_common import (
    BOX_FACES,
    load_selected_points,
    mesh_fit_error,
    minimum_obb,
    read_request,
    write_result,
)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--request", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()

    started = time.perf_counter()
    request = read_request(args.request)
    points, selection = load_selected_points(args.input, request)
    vertices, rotation, half_extents, robust = minimum_obb(points)
    mesh = {
        "vertices": vertices.tolist(),
        "faces": BOX_FACES,
    }
    center = vertices.mean(axis=0)
    result = {
        "method": "minimum-obb",
        "meshes": [mesh],
        "fittingError": mesh_fit_error(points, [mesh]),
        "statistics": {
            **selection,
            "meshCount": 1,
            "vertexCount": 8,
            "faceCount": 6,
            "elapsedSeconds": time.perf_counter() - started,
            "robustFallbackUsed": robust,
        },
        "obb": {
            "center": center.tolist(),
            "axes": rotation.T.tolist(),
            "halfExtents": half_extents.tolist(),
            "volume": float(8 * half_extents.prod()),
        },
    }
    write_result(args.output, result)


if __name__ == "__main__":
    main()
