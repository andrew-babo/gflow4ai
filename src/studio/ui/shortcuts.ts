export function primaryShortcutModifier(platform: string): { label: string; aria: string } {
  return platform.startsWith("darwin") ? { label: "⌘", aria: "Meta" } : { label: "Ctrl+", aria: "Control" };
}
