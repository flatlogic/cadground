import { describe, expect, it } from "vitest";
import { analyzeBoundaryCrossing } from "./regionBoundsEvidence";

describe("region boundary crossing evidence", () => {
  it("counts unique outside IDs and flags a densely crossed face", () => {
    const points = Array.from({ length: 12 }, (_, index) => {
      const y = -0.8 + (index % 4) * 0.5;
      const z = -0.6 + Math.floor(index / 4) * 0.6;
      return [
        {
          id: index,
          world: [0.99, y, z] as [number, number, number],
        },
        {
          id: 100 + index,
          world: [1.01, y, z] as [number, number, number],
        },
      ];
    }).flat();
    const evidence = analyzeBoundaryCrossing(
      points,
      {
        kind: "obb",
        center: [0, 0, 0],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [1, 1, 1],
      },
      0.005,
    );

    expect(evidence.find(({ face }) => face === "+x")).toMatchObject({
      crossingMatchCount: 12,
      likelyClipped: true,
      crossingClusters: [
        expect.objectContaining({
          id: "cluster-1",
          crossingMatchCount: 12,
          outsidePointIds: expect.arrayContaining([100, 101, 102]),
        }),
      ],
    });
    expect(evidence.find(({ face }) => face === "-x")?.likelyClipped).toBe(
      false,
    );
  });

  it("does not treat one dense crossing patch as broad continuation", () => {
    const points = Array.from({ length: 12 }, (_, index) => [
      {
        id: index,
        world: [0.995, index * 0.0001, 0] as [
          number,
          number,
          number,
        ],
      },
      {
        id: 100 + index,
        world: [1.005, index * 0.0001, 0] as [
          number,
          number,
          number,
        ],
      },
    ]).flat();
    const positiveX = analyzeBoundaryCrossing(
      points,
      {
        kind: "obb",
        center: [0, 0, 0],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [1, 1, 1],
      },
      0.001,
    ).find(({ face }) => face === "+x");

    expect(positiveX).toMatchObject({
      crossingMatchCount: 12,
      crossingCellCount: 1,
      bandWidth: 0.01,
      likelyClipped: false,
    });
  });

  it("separates distinct crossing patches for independent resolution", () => {
    const points = [-0.5, 0.5].flatMap((y, groupIndex) =>
      Array.from({ length: 12 }, (_, index) => {
        const z = (index % 3) * 0.02;
        const offset = groupIndex * 1_000 + index;
        return [
          {
            id: offset,
            world: [0.995, y, z] as [number, number, number],
          },
          {
            id: 100 + offset,
            world: [1.005, y, z] as [number, number, number],
          },
        ];
      }).flat(),
    );
    const positiveX = analyzeBoundaryCrossing(
      points,
      {
        kind: "obb",
        center: [0, 0, 0],
        axes: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
        ],
        halfExtents: [1, 1, 1],
      },
      0.005,
    ).find(({ face }) => face === "+x");

    expect(positiveX?.crossingClusters).toHaveLength(2);
    expect(positiveX?.crossingClusters?.map(({ id }) => id)).toEqual([
      "cluster-1",
      "cluster-2",
    ]);
  });
});
