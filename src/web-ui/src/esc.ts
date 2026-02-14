/** HTML-escape a string to prevent XSS in innerHTML. */
const escDiv = typeof document !== "undefined" ? document.createElement("div") : null;

export function esc(s: string): string {
  if (!escDiv) return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  escDiv.textContent = s;
  return escDiv.innerHTML;
}
