export type ReplicadLibrary = typeof import("replicad");

let replicadPromise: Promise<ReplicadLibrary> | undefined;

export const loadReplicad = (): Promise<ReplicadLibrary> => {
  if (!replicadPromise) {
    replicadPromise = Promise.all([
      import("replicad"),
      import("replicad-opencascadejs"),
    ]).then(async ([replicad, opencascade]) => {
      replicad.setOC(await opencascade.default());
      return replicad;
    });
  }
  return replicadPromise;
};
