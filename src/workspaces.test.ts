import { describe, expect, it } from "vitest";
import {
  browserUrlForWorkspace,
  DEFAULT_WORKSPACE_ID,
  hasWorkspaceInUrl,
  normalizeWorkspaceId,
  urlForWorkspace,
  workspaceIdFromUrl,
} from "./workspaces";

describe("workspace URLs", () => {
  it("uses the default workspace when no ID is present", () => {
    expect(workspaceIdFromUrl("http://127.0.0.1:5173/")).toBe(
      DEFAULT_WORKSPACE_ID,
    );
  });

  it("distinguishes the project launcher from a workspace URL", () => {
    expect(hasWorkspaceInUrl("http://127.0.0.1:5173/")).toBe(false);
    expect(
      hasWorkspaceInUrl(
        "http://127.0.0.1:5173/?workspace=tower-test",
      ),
    ).toBe(true);
  });

  it("normalizes and preserves workspace routing parameters", () => {
    expect(normalizeWorkspaceId(" Tower-Test ")).toBe("tower-test");
    expect(
      urlForWorkspace(
        "http://127.0.0.1:5174/experimental/poisson?detail=high",
        "tower-test",
      ),
    ).toBe(
      "http://127.0.0.1:5174/experimental/poisson?detail=high&workspace=tower-test",
    );
    expect(
      browserUrlForWorkspace(
        "http://127.0.0.1:5173/?workspace=default#old",
        "tower-test",
      ),
    ).toBe("http://127.0.0.1:5173/?workspace=tower-test");
  });

  it("rejects unsafe workspace IDs", () => {
    expect(() => normalizeWorkspaceId("../tower")).toThrow(
      "Workspace IDs",
    );
    expect(() => normalizeWorkspaceId("tower_test")).toThrow(
      "Workspace IDs",
    );
  });
});
