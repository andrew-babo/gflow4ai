/**
 * Copies text to the clipboard: the async Clipboard API when allowed, else a hidden textarea + execCommand
 * (works in the Electron renderer even where clipboard permissions are locked down).
 */
export async function copyText(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch {
    /* fall back below */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  const prev = document.activeElement as HTMLElement | null;
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand("copy");
  ta.remove();
  prev?.focus?.();
  if (!ok) throw new Error("Không sao chép được — chọn chữ rồi dùng phím tắt sao chép");
}

/** Saves text as a file from the web preview (the desktop app uses a native "Save as" dialog). */
export function downloadText(name: string, text: string, type = "text/markdown;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
