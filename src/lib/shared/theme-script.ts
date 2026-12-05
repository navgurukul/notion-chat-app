/** localStorage key for an explicit theme choice. No stored value means "follow the device". */
export const THEME_STORAGE_KEY = "notion-chat-theme";

/**
 * Runs in <head> before first paint, so the page never flashes the wrong theme.
 * Uses the saved choice if there is one, otherwise the device's preference.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("${THEME_STORAGE_KEY}");if(t!=="light"&&t!=="dark"){t=window.matchMedia("(prefers-color-scheme: light)").matches?"light":"dark"}document.documentElement.classList.add(t)}catch(e){document.documentElement.classList.add("dark")}})();`;
