import "./chatResize.scss";

export function enableChatResize(
  panel: HTMLElement,
  controlDock: HTMLElement,
): () => void {
  const workspace = panel.parentElement;
  const leftRail = workspace?.querySelector<HTMLElement>(".tool-rail-left");
  const rightRail = workspace?.querySelector<HTMLElement>(".tool-rail-right");
  if (!workspace || !leftRail || !rightRail) {
    throw new Error("CADground could not initialize the chat resize handle.");
  }

  const handle = document.createElement("div");
  handle.className = "codex-chat-resize-handle";
  handle.tabIndex = 0;
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-label", "Chat width");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-controls", panel.id);
  handle.title = "Drag to resize chat. Use arrow keys when focused.";
  panel.append(handle);

  let preferredWidth = 720;
  let minimum = 420;
  let maximum = 720;
  let width = preferredWidth;
  let drag: { pointerId: number; x: number; width: number } | undefined;

  const updateWidth = (): void => {
    const available = workspace.clientWidth
      - leftRail.getBoundingClientRect().width
      - rightRail.getBoundingClientRect().width
      - controlDock.getBoundingClientRect().width;
    // Keep space for the model, even when the right-hand tools are open.
    const viewportMinimum = Math.min(360, available * 0.45);
    maximum = Math.max(0, Math.floor(available - viewportMinimum));
    minimum = Math.min(420, maximum);
    width = Math.round(Math.max(minimum, Math.min(preferredWidth, maximum)));
    panel.style.setProperty("--chat-panel-width", `${width}px`);
    handle.setAttribute("aria-valuemin", String(minimum));
    handle.setAttribute("aria-valuemax", String(maximum));
    handle.setAttribute("aria-valuenow", String(width));
    handle.setAttribute("aria-valuetext", `${width} pixels`);
  };

  const setWidth = (value: number): void => {
    preferredWidth = Math.max(minimum, Math.min(value, maximum));
    updateWidth();
  };

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || drag) {
      return;
    }
    event.preventDefault();
    handle.focus();
    handle.setPointerCapture(event.pointerId);
    drag = { pointerId: event.pointerId, x: event.clientX, width };
    workspace.classList.add("is-resizing-chat");
  });
  handle.addEventListener("pointermove", (event) => {
    if (drag && event.pointerId === drag.pointerId) {
      setWidth(drag.width + event.clientX - drag.x);
    }
  });

  const stopDrag = (): void => {
    if (drag && handle.hasPointerCapture(drag.pointerId)) {
      handle.releasePointerCapture(drag.pointerId);
    }
    drag = undefined;
    workspace.classList.remove("is-resizing-chat");
  };
  handle.addEventListener("pointerup", stopDrag);
  handle.addEventListener("pointercancel", stopDrag);
  handle.addEventListener("lostpointercapture", stopDrag);
  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 50 : 10;
    switch (event.key) {
      case "ArrowLeft":
        setWidth(width - step);
        break;
      case "ArrowRight":
        setWidth(width + step);
        break;
      case "Home":
        setWidth(minimum);
        break;
      case "End":
        setWidth(maximum);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const observer = new ResizeObserver(updateWidth);
  for (const element of [workspace, panel, controlDock, leftRail, rightRail]) {
    observer.observe(element);
  }
  updateWidth();

  return () => {
    stopDrag();
    observer.disconnect();
    handle.remove();
    panel.style.removeProperty("--chat-panel-width");
  };
}
