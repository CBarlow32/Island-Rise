// Header "About us" menu. The menu is a native <details> element, so it already
// opens and closes with a click, tap, Enter or Space without this script.
// This adds two things people expect from a menu:
//   - Escape closes it and puts focus back on "About us"
//   - clicking or tabbing anywhere outside closes it
(() => {
    const menu = document.querySelector("[data-nav-menu]");
    if (!menu) return;
    const summary = menu.querySelector("summary");
    document.addEventListener("keydown", event => {
        if (event.key === "Escape" && menu.open) {
            menu.open = false;
            summary.focus();
        }
    });
    document.addEventListener("click", event => {
        if (menu.open && !menu.contains(event.target)) menu.open = false;
    });
    menu.addEventListener("focusout", event => {
        if (menu.open && event.relatedTarget && !menu.contains(event.relatedTarget)) menu.open = false;
    });
})();
