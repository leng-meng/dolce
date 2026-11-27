// Interface colour mode only. The notation page and exported PPTX/PDF use their
// own score styles and must never inherit this browser preference.
import { onLangChange, t } from "../i18n";

type UiTheme = "dark" | "light";
const STORAGE_KEY = "dolce-ui-theme";

function readUiTheme(): UiTheme {
  try {
    return localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark"; // private browsing, disabled storage, etc.
  }
}

let currentTheme: UiTheme = readUiTheme();

// Apply before boot awaits fonts/metadata, so a previously selected light mode
// does not flash the dark workspace during startup.
document.documentElement.dataset.uiTheme = currentTheme;

function setUiTheme(theme: UiTheme): void {
  currentTheme = theme;
  document.documentElement.dataset.uiTheme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch { /* storage is optional */ }
}

export function mountUiThemeToggle(): void {
  const button = document.getElementById("btn-ui-theme") as HTMLButtonElement | null;
  if (!button) return;
  const icon = button.querySelector<HTMLElement>(".ui-theme-icon");
  const label = button.querySelector<HTMLElement>(".ui-theme-label");
  const update = (): void => {
    const isLight = currentTheme === "light";
    const action = t(isLight ? "header.themeToDark" : "header.themeToLight");
    if (icon) icon.textContent = isLight ? "☾" : "☀";
    if (label) label.textContent = t(isLight ? "header.themeDarkLabel" : "header.themeLightLabel");
    button.title = action;
    button.setAttribute("aria-label", action);
    button.setAttribute("aria-pressed", String(isLight));
  };
  button.addEventListener("click", () => {
    setUiTheme(currentTheme === "light" ? "dark" : "light");
    update();
  });
  onLangChange(update);
  update();
}
