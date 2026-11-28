import type { BrowserCommand } from "../bridge/protocol";

export type McpScope = "mcp:read" | "mcp:write";
export const EXTERNAL_TOOL_POLICY: Record<string, McpScope | "blocked"> = {
  list_files: "mcp:read", read_file: "mcp:read", write_file: "mcp:write", edit_file: "mcp:write",
  rename_file: "mcp:write", delete_file: "mcp:write", create_directory: "mcp:write",
  begin_file_upload: "mcp:write", upload_file_chunk: "mcp:write", finish_file_upload: "mcp:write", cancel_file_upload: "mcp:write",
  list_workspaces: "mcp:read", get_current_workspace: "mcp:read", select_workspace: "mcp:read",
  get_scene_state: "mcp:read", list_objects: "mcp:read", get_object: "mcp:read",
  create_object: "mcp:write", update_object: "mcp:write", delete_object: "mcp:write",
  set_visibility: "mcp:write", evaluate_fit: "mcp:read", spawn_drone: "mcp:write",
  select_drone: "mcp:write", delete_drone: "mcp:write", set_focus: "mcp:write",
  clear_focus: "mcp:write", set_viewport: "mcp:write", move_camera: "mcp:write",
  rotate_camera: "mcp:write", look_at: "mcp:write", reset_camera: "mcp:write",
  get_user_viewpoint: "mcp:read", take_picture: "mcp:read", take_orthographic_picture: "mcp:read",
  extract_potential_surface: "blocked", pick: "mcp:read", pick_nearest_visible: "mcp:read",
  measure: "mcp:read", select_object: "mcp:write", update_component: "mcp:write",
  merge_objects: "mcp:write", unmerge_object: "mcp:write", import_model: "mcp:write",
  move_object: "mcp:write", add_point_region: "mcp:write", delete_point_region: "mcp:write", update_point_region: "mcp:write", export_scene: "mcp:write",
  add_shape: "mcp:write", delete_component: "mcp:write", update_shape: "mcp:write",
  reconstruct_scan_surface_mesh: "mcp:write", fit_minimum_oriented_box: "mcp:write",
  fit_mesh_with_fixed_topology: "mcp:write", fit_bspline_surface: "mcp:write",
  add_mesh: "mcp:write", update_mesh: "mcp:write", add_surface: "mcp:write",
  update_surface: "mcp:write", trim_surface: "mcp:write",
};

// Funded AI extraction is excluded until consent and billing are implemented.
const READ_COMMANDS = new Set([
  "scene.get", "picture.get", "viewport.getUserViewpoint", "camera.takePicture",
  "picture.takeOrthographic", "picture.pick", "picture.pickMany", "picture.pickNearestVisible",
  "fit.evaluate", "pointCloud.getAsset",
]);
const WRITE_COMMANDS = new Set([
  "object.create", "scene.export", "object.update", "object.delete", "visibility.set", "drone.spawn", "drone.select",
  "drone.delete", "focus.set", "focus.clear", "viewport.set", "camera.move",
  "camera.rotate", "camera.lookAt", "camera.reset", "selection.set", "component.update",
  "object.merge", "object.unmerge", "object.move", "region.add", "region.delete",
  "shape.add", "component.delete", "shape.update", "mesh.add", "mesh.update",
  "surface.add", "surface.update", "surface.trim", "model.import", "poisson.reconstruct",
  "region.reconstruct", "shape.delete", "surface.delete", "mesh.delete", "region.update",
]);

export function toolAllowed(name: string, scopes: readonly string[]): boolean {
  const scope = EXTERNAL_TOOL_POLICY[name];
  return scope !== undefined && scope !== "blocked" && scopes.includes(scope);
}

export function assertExternalTool(name: string, scopes: readonly string[]): void {
  if (!toolAllowed(name, scopes)) {
    throw new Error("This tool is not available for this external AI connection. CADground-funded AI tools require separate consent and credits.");
  }
}

export function assertExternalCaptureSize(width: unknown, height: unknown, defaultWidth = 1280, defaultHeight = 720): void {
  const w = width ?? defaultWidth;
  const h = height ?? defaultHeight;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || (w as number) < 1 || (h as number) < 1 ||
      (w as number) > 4096 || (h as number) > 4096 || (w as number) * (h as number) > 4_000_000) {
    throw new Error("External MCP captures are limited to 4096 pixels per side and 4 million pixels total.");
  }
}

export function assertExternalToolInput(name: string, args: Record<string, unknown>): void {
  if (name === "create_object" &&
      !(Array.isArray(args.source_region_ids) && args.source_region_ids.length) &&
      !(Array.isArray(args.component_ids) && args.component_ids.length)) {
    throw new Error("External AI can create objects from existing regions/components. Funded image extraction requires separate consent and credits.");
  }
  if (["take_picture", "take_orthographic_picture"].includes(name)) assertExternalCaptureSize(args.width, args.height);
  if (name === "get_user_viewpoint") assertExternalCaptureSize(args.width, args.height, 1440, 1000);
}

export function assertExternalCommand(command: BrowserCommand, scopes: readonly string[]): void {
  if (command.type === "object.create" && (command.args.object.surfaceExtraction ||
      (!command.args.object.sourceRegionIds?.length && !command.args.object.componentIds.length))) {
    throw new Error("External object creation requires existing regions/components without funded image extraction.");
  }
  if (command.type === "camera.takePicture" || command.type === "picture.takeOrthographic") {
    assertExternalCaptureSize(command.args?.width, command.args?.height);
  }
  if (command.type === "viewport.getUserViewpoint") {
    assertExternalCaptureSize(command.args.width, command.args.height, 1440, 1000);
  }
  if (READ_COMMANDS.has(command.type) && scopes.includes("mcp:read")) return;
  if (WRITE_COMMANDS.has(command.type) && scopes.includes("mcp:write")) return;
  throw new Error("This command is not allowed by the external MCP project permission.");
}
