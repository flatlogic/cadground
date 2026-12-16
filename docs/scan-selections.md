# Mark, organize and export scan geometry

Mark region works on source points, scan triangles, imported mesh faces and
whole CAD components. It also works in model projects with no point cloud.
Choose Points, Mesh faces and/or CAD components, then paint the geometry.
The marked elements appear in magenta while painting and when the saved region
is selected. Mesh face highlighting follows the actual faces; whole-component
highlighting covers the entire selected component.

Selection normally stops at the front visible surface. Enable **Select through**
to reach geometry behind it. Hidden objects and disabled layers are never brush
targets. Use the existing remove, undo and clear controls to correct a draft;
navigation preserves it. Save the region to preserve exact membership.

In the region inspector, assign the selection to a new or existing object.
The object's eye control now hides or restores that original source geometry.
Parent visibility also applies. Unassign returns it to the unassigned source;
deleting a source-only object preserves the scan. Assignments never rewrite the
uploaded file. Two objects cannot own overlapping source elements or conflicting
whole/partial CAD components.

**Exclude from fitting** is independent of visibility. It omits the selected
points/faces/components from applicable fitting, extraction and scoped exports.
Switch back to inspection to restore eligibility. Exact selections remain exact;
their display bounding boxes are not substituted for their masks. Shared vertices
on adjacent retained faces are preserved. A mesh topology edit requires removing
or replacing affected face selections first.

## Export

Use **File → Download CADground (.json)** to send editable CAD to another
CADground installation. Open it with **File → Import scene JSON…**. This includes
all CAD components, object groups, names, colors and CAD selections, including
hidden components. The scan, chat, pictures and project files are not included.
Imported models retain their embedded geometry; original STEP surfaces require
the original STEP file separately. **Scene snapshot** keeps the original scene
references for a backup, so it requires the original scan and project files.

Choose **CAD only (.glb)** to export the reconstruction without the scan. This
also works when the scene uses a streamed LAZ/COPC scan. Choose **Scan + CAD (.glb)**
and **Visible** to export the retained textured scan with CAD.
GLB embeds textures and preserves UVs, materials, object names and instance
transforms. Coordinates are metres with Y up. Reopen the result to verify it.
**All** also includes hidden geometry. Both explicit scopes omit exclusions,
reference meshes and viewport helpers. STEP and STL contain CAD in millimetres.
Legacy API calls to STEP/STL without a scope retain their unfiltered behavior.

Resident GLB, PLY and PCD sources support exact source membership. Face-bearing
PLY also supports mesh selection. Progressive COPC does not yet support exact
source ownership or combined GLB export; these operations return a clear error
instead of using a sampled subset. CAD-only selection still works in those scenes.

## MCP

Only two tool names are added: `update_point_region` and `export_scene`.

1. Read `get_scene_state` for source keys, topology keys and linked geometry assets.
2. Call `add_point_region` with either `volume` or `selection`. Exact selection
   forms are `{kind: "points" | "faces", source_key, ids}`, `{kind: "mesh_faces",
   mesh_id, topology_key, ids}`, `{kind: "components", ids}`, or `{items: [...]}`.
   Large selections belong in project JSON, supplied as `{project_file_path:
   "outputs/analysis/selection.json"}`. That file may also contain `{membership: ...}`
   using the encoded membership from a linked region asset. `{kind: "unassigned"}`
   saves the currently unowned source faces, or points for point-only sources.
3. `create_object` accepts `id`, `name`, `class` and `source_region_ids` and/or
   `component_ids` without discovery pictures. `update_object` accepts replacement
   `source_region_ids`; omit to keep bindings or pass `[]` to unassign.
4. `update_object({id, visible: false})` hides the source. Separately use
   `update_point_region({id, mode: "exclude", reason: "Omitted furniture"})`
   to exclude it. Region updates preserve membership unless replaced explicitly.
5. `export_scene({format: "glb", scope: "visible", project_file_path:
   "outputs/retained-scene.glb"})` returns the new output path, download URL,
   captured scene/model revision and compact geometry counts. Existing files
   are not overwritten.

Inline selections are limited to 4,096 IDs per item. Read responses link bulk
geometry and membership assets instead of expanding bitsets into model context.
External MCP clients need write access for assignment, region changes and export.
