// Home page "How would you like to help?" switcher.
// The donor path is in the HTML already; this swaps the text and link for the other paths.
(function () {
    var panel = document.getElementById("involved");
    if (!panel) return;

    // The text for each path (kept in step with PATHS in routes/public.js).
    var paths = {
        donor: {
            title: "Give",
            text: "Fund school fees, clean water, and new local jobs. Tell us what you'd like to support and a real person will follow up.",
            cta: "Start a donor inquiry"
        },
        university: {
            title: "Partner as a university",
            text: "Browse open, funded projects your students can take on for class credit, then tell us about your team.",
            cta: "See the project board"
        },
        business: {
            title: "Partner as a business",
            text: "Share expertise, mentoring, or supplies with our local businesses.",
            cta: "Start a business inquiry"
        }
    };

    var tabs = panel.querySelectorAll("[role=tab]");
    var title = panel.querySelector("[data-field=title]");
    var text = panel.querySelector("[data-field=text]");
    var cta = panel.querySelector("[data-field=cta]");

    // Show one path: mark its tab selected (for screen readers) and swap the text
    // and link. Only the selected tab is in the Tab order, as ARIA tabs expect.
    function select(tab) {
        var key = tab.getAttribute("data-path");
        tabs.forEach(function (t) {
            var on = t === tab;
            t.setAttribute("aria-selected", on ? "true" : "false");
            t.tabIndex = on ? 0 : -1;
        });
        title.textContent = paths[key].title;
        text.textContent = paths[key].text;
        cta.textContent = paths[key].cta;
        cta.href = key === "university" ? "/university-projects" : "/get-involved?type=" + key;
    }

    tabs.forEach(function (tab, i) {
        tab.tabIndex = i === 0 ? 0 : -1;
        tab.addEventListener("click", function () { select(tab); });
        // Left and right arrow keys move between tabs.
        tab.addEventListener("keydown", function (e) {
            if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
            var next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
            next.focus();
            select(next);
        });
    });
})();
