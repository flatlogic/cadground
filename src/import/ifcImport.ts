import { Color, Matrix4, Vector3 } from "three";
import { IfcAPI, IFCRELDEFINESBYPROPERTIES, IFCRELDEFINESBYTYPE } from "web-ifc";
import type { IfcElement, Vec3 } from "../core/types";
import type { ParsedModelPart } from "./modelImport";

const propertySet = (api: IfcAPI, model: number, id: number) => {
  const set = api.GetLine(model, id);
  const values: IfcElement["properties"][string] = Object.create(null);
  for (const handle of set.HasProperties ?? set.Quantities ?? []) {
    const property = api.GetLine(model, handle.value);
    const quantity = Object.keys(property).find(key => /^(Length|Area|Volume|Count|Weight|Time|Number)Value$/.test(key));
    const value = quantity ? property[quantity]?.value : property.NominalValue?.value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values[property.Name.value] = value;
    }
  }
  return { name: set.Name?.value ?? `#${id}`, values };
};

// Type properties are inherited. A property on the occurrence overrides the same type property.
const elementProperties = (api: IfcAPI, model: number) => {
  const result = new Map<number, IfcElement["properties"]>();
  const sets = new Map<number, ReturnType<typeof propertySet>>();
  for (const relationType of [IFCRELDEFINESBYTYPE, IFCRELDEFINESBYPROPERTIES]) {
    const relations = api.GetLineIDsWithType(model, relationType);
    for (let i = 0; i < relations.size(); i++) {
      const relation = api.GetLine(model, relations.get(i));
      const definitions = relationType === IFCRELDEFINESBYTYPE
        ? api.GetLine(model, relation.RelatingType.value).HasPropertySets ?? []
        : [relation.RelatingPropertyDefinition].flat();
      for (const handle of definitions) {
        const setId = handle.value;
        const set = sets.get(setId) ?? propertySet(api, model, setId);
        sets.set(setId, set);
        for (const element of relation.RelatedObjects) {
          const properties = result.get(element.value) ?? Object.create(null);
          properties[set.name] = { ...properties[set.name], ...set.values };
          result.set(element.value, properties);
        }
      }
    }
  }
  return result;
};

export const parseIfc = async (file: File): Promise<ParsedModelPart[]> => {
  const api = new IfcAPI();
  if (typeof window === "undefined") {
    await api.Init(undefined, true);
  } else {
    const { default: wasm } = await import("web-ifc/web-ifc.wasm?url");
    await api.Init(() => new URL(wasm, window.location.href).href, true);
  }
  try {
    const model = api.OpenModel(new Uint8Array(await file.arrayBuffer()), { COORDINATE_TO_ORIGIN: false });
    if (model < 0) {
      throw new Error("Could not open this IFC file. Check its IFC schema and contents.");
    }
    const properties = elementProperties(api, model);
    const parts: ParsedModelPart[] = [];
    api.StreamAllMeshes(model, mesh => {
      const line = api.GetLine(model, mesh.expressID);
      const type = api.GetNameFromTypeCode(line.type);
      const ifc: IfcElement = {
        type, expressId: mesh.expressID, globalId: line.GlobalId.value,
        properties: properties.get(mesh.expressID) ?? {},
      };
      for (let i = 0; i < mesh.geometries.size(); i++) {
        const placed = mesh.geometries.get(i);
        const geometry = api.GetGeometry(model, placed.geometryExpressID);
        try {
          const data = api.GetVertexArray(geometry.GetVertexData(), geometry.GetVertexDataSize());
          const indices = api.GetIndexArray(geometry.GetIndexData(), geometry.GetIndexDataSize());
          if (!indices.length) {
            continue;
          }
          const transform = new Matrix4().fromArray(placed.flatTransformation);
          const point = new Vector3();
          const vertices: Vec3[] = [];
          for (let j = 0; j < data.length; j += 6) {
            vertices.push(point.fromArray(data, j).applyMatrix4(transform).toArray());
          }
          const faces: number[][] = [];
          for (let j = 0; j < indices.length; j += 3) {
            faces.push([indices[j]!, indices[j + 1]!, indices[j + 2]!]);
          }
          const { x, y, z } = placed.color;
          parts.push({
            name: line.Name?.value || type, ifc, vertices, faces,
            color: `#${new Color(x, y, z).getHexString()}`, hasTexture: false,
          });
        } finally {
          geometry.delete();
        }
      }
    });
    if (!parts.length) {
      throw new Error("The IFC file contains no displayable element geometry.");
    }
    return parts;
  } finally {
    api.Dispose();
  }
};
