// Inquiry form helpers. The form works without JavaScript; this only tidies it up.
(function () {
    var form = document.querySelector(".inquiry-form");
    if (!form) return;

    // Show "Giving range" only for donors/funders and "University" only for universities.
    var typeSelect = form.querySelector("[name=inquiry_type]");
    var optional = form.querySelectorAll("[data-show-for]");

    function update() {
        var type = typeSelect.value;
        optional.forEach(function (el) {
            var show = el.getAttribute("data-show-for").split(" ").indexOf(type) !== -1;
            el.hidden = !show;
        });
    }

    if (typeSelect) {
        typeSelect.addEventListener("change", update);
        update();
    }

    // After a failed submit, move focus to the error summary so screen readers announce it.
    var summary = document.getElementById("form-errors");
    if (summary) summary.focus();
})();
