export function documentationLink(page: string, label: string, text = false): string {
  const description = `${label} (opens documentation in a new tab)`;
  return `<a class="cg-help-link${text ? " cg-help-link--text" : ""}"
    href="https://cadground.ai/docs/${page}" target="_blank" rel="noopener noreferrer"
    title="${description}" aria-label="${description}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" />
      <path d="M9.5 9a2.5 2.5 0 1 1 4.2 1.8c-1 .6-1.7 1-1.7 2.7M12 17h.01" /></svg>
    ${text ? `<span>${label}</span>` : ""}
  </a>`;
}
