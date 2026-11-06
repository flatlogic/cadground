let downloadFrame: HTMLIFrameElement | undefined;

export const bindProjectDownload = (link: HTMLAnchorElement): void => {
  if (!downloadFrame?.isConnected) {
    downloadFrame = document.createElement("iframe");
    downloadFrame.name = `cadground-download-${crypto.randomUUID()}`;
    downloadFrame.hidden = true;
    downloadFrame.title = "Project file download";
    downloadFrame.dataset.cadgroundDownload = "";
    document.body.append(downloadFrame);
  }
  // Native `download` and new tabs lose the editor's partitioned cookie in
  // Chromium. An attachment response in a child frame retains that partition
  // and streams directly to the browser download manager, including large files.
  link.removeAttribute("download");
  link.target = downloadFrame.name;
};
