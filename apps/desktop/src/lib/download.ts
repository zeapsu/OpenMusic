/**
 * Saves via a blob: `<a download>` is ignored across origins, and the Electron
 * shell blocks the navigation that would replace it.
 */
export const downloadFile = async (url: string, nameFor: (contentType: string) => string): Promise<void> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}.`);
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = nameFor(blob.type);
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 10_000);
};
