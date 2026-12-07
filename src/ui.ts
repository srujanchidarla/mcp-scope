import { readFileSync } from "node:fs";

let html: string | undefined;

/** The UI is one self-contained HTML file, copied next to this module at build time. */
export function renderUi(): string {
  html ??= readFileSync(new URL("./ui.html", import.meta.url), "utf8");
  return html;
}
