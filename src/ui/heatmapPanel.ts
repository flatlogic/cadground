import { mm, SUPPORT_LIMIT } from "../fit/heatmap";
import type { FitHeatmap } from "../viewer/FitHeatmap";

export const heatmapPanel = `
  <section id="heatmap-panel" class="viewport-panel" aria-label="Heatmap" hidden>
    <header>
      <strong id="heatmap-direction">Scan → model</strong>
      <button type="button" id="heatmap-help" aria-label="About heatmap directions" aria-describedby="heatmap-tip">?</button>
      <span role="tooltip" id="heatmap-tip">Scan → model shows what the reconstruction misses. Model → scan shows surfaces without nearby scan support. Sparse data or occlusion can leave a correct surface unsupported.</span>
      <button type="button" id="heatmap-close" aria-label="Close heatmap">×</button>
    </header>
    <div id="heatmap-scope"></div>
    <div id="heatmap-status" role="status"></div>
    <progress id="heatmap-progress" aria-label="Colouring visible scan points" hidden></progress>
    <button id="heatmap-retry" type="button" hidden>Recalculate</button>
    <div id="heatmap-metrics" hidden>
      <div><strong id="heatmap-coverage"></strong>Within tolerance</div>
      <div><strong id="heatmap-median"></strong>Median</div>
      <div><strong id="heatmap-p95"></strong>P95</div>
    </div>
    <div id="heatmap-sample"></div>
    <div class="heatmap-scale" aria-hidden="true"></div>
    <div id="heatmap-ticks"></div>
    <div class="heatmap-key">
      <span>Unmeasured</span><span>Excluded</span><span id="heatmap-support" hidden></span>
    </div>
    <div id="heatmap-counts"></div>
    <div class="heatmap-tolerance">
      <label for="heatmap-mm">Tolerance (mm)</label>
      <input type="number" id="heatmap-mm" min="0.1" step="any" value="30" required />
      <button type="button" data-mm="10">10</button>
      <button type="button" data-mm="30">30</button>
      <button type="button" data-mm="50">50</button>
    </div>
    <label><input type="checkbox" id="heatmap-outliers" /> Only outside tolerance</label>
    <details>
      <summary>Advanced</summary>
      <label><input type="checkbox" id="heatmap-model" /> On model</label>
      <label id="heatmap-focus-label" hidden><input type="checkbox" id="heatmap-focus" /> Use current focus</label>
      <div id="heatmap-support-note" hidden></div>
    </details>
  </section>
`;

export function renderHeatmapPanel(panel: HTMLElement, fit: FitHeatmap | undefined, error?: string) {
  const get = (id: string) => panel.querySelector<HTMLElement>("#heatmap-" + id)!;
  const status = get("status");
  const progress = get("progress") as HTMLProgressElement;
  const analysis = fit?.analysis;
  const model = fit?.onModel === true;
  const failure = error ?? fit?.error;
  const loading = fit?.active && !failure && !analysis;
  const colouring = fit?.active && fit.completed < fit.total;
  get("retry").hidden = !failure;
  get("metrics").hidden = !analysis || Boolean(failure);
  status.classList.toggle("is-error", Boolean(failure));
  status.textContent = failure ?? [
    loading && fit.progressive ? "Sampling the source scan… Large scans can take several minutes." : "",
    loading && !fit.progressive ? "Measuring the scan…" : "",
    colouring ? `Colouring ${model ? "surfaces" : "visible points"} · ${Math.floor(100 * fit.completed / fit.total)}%` : "",
  ].filter(Boolean).join(" ");
  progress.hidden = !loading && !colouring;
  progress.setAttribute("aria-label", model ? "Colouring model surfaces" : "Measuring scan points");
  if (colouring) {
    progress.value = fit.completed / fit.total;
  } else {
    progress.removeAttribute("value");
  }
  get("close").ariaLabel = loading || colouring ? "Cancel heatmap" : "Close heatmap";
  get("direction").textContent = model ? "Model → scan" : "Scan → model";
  get("sample").textContent = "";
  get("counts").textContent = "";
  get("support").hidden = !model;
  get("support-note").hidden = !model;
  if (!fit || failure) {
    return;
  }
  const tolerance = fit.tolerance.value;
  const ticks = get("ticks");
  ticks.replaceChildren(...["0", mm(tolerance), mm(tolerance * 2), mm(tolerance * SUPPORT_LIMIT) + "+ mm"].map(text => {
    const tick = document.createElement("span");
    tick.textContent = text;
    return tick;
  }));
  get("support").textContent = "No nearby support";
  get("support-note").textContent = `Purple means no scan support within ${mm(tolerance * SUPPORT_LIMIT)} mm. Sparse or occluded areas can lack support even when the model is correct.`;
  if (!analysis) {
    return;
  }
  const result = analysis.result;
  const { sampling } = result;
  const stats = model ? result.cadToCloud : result.cloudToCad;
  const distances = model ? analysis.cadResiduals : analysis.cloudResiduals;
  const passing = distances.reduce((count, distance) => count + Number(distance <= tolerance), 0);
  get("coverage").textContent = (100 * passing / stats.count).toFixed(1) + "%";
  get("median").textContent = mm(stats.median) + " mm";
  get("p95").textContent = mm(stats.p95) + " mm";
  const count = (n: number) => n.toLocaleString("en-US");
  get("sample").textContent = model
    ? `${count(stats.count)} model samples · ${sampling.supportMeshTriangles ? count(sampling.supportMeshTriangles) + " scan triangles" : count(sampling.supportCloudPoints) + " scan support points"}`
    : `${count(stats.count)} of ${count(sampling.activeCloudPoints)} eligible scan points sampled`;
  const counts = [
    `${count(stats.count - passing)} outside tolerance`,
    `${count(sampling.excludedCloudPoints)} scan points excluded`,
  ];
  if (sampling.outsideFocusPoints) {
    counts.push(`${count(sampling.outsideFocusPoints)} outside focus`);
  }
  if (sampling.inferredCadEntityIds?.length) {
    counts.push(`${count(sampling.inferredCadEntityIds.length)} inferred components excluded`);
  }
  if (model) {
    const unsupported = distances.reduce((n, d) => n + Number(d > tolerance * SUPPORT_LIMIT), 0);
    counts.push(`${count(unsupported)} without support within ${mm(tolerance * SUPPORT_LIMIT)} mm`);
  }
  get("counts").textContent = counts.join(" · ");
}
