// Inquiry form helpers. The form works without JavaScript; this only tidies it up.
(function () {
    var form = document.querySelector(".inquiry-form");
    if (!form) return;

    // The parts of the form this script shows, hides or relabels.
    var typeSelect = form.querySelector("[name=inquiry_type]");
    var countrySelect = form.querySelector("[name=country]");
    var optional = form.querySelectorAll("[data-show-for]");
    var orgHint = form.querySelector("[data-org-hint]");
    var usState = form.querySelector("[data-country-us]");
    var otherRegion = form.querySelector("[data-country-other]");

    // Organizations must name themselves (the server checks this too)
    var ORG_TYPES = ["funder", "university", "business"];

    // Show "Giving range" only for donors/funders and "University" only for universities,
    // and say whether Organization is needed for the "I am" choice.
    function updateType() {
        var type = typeSelect.value;
        optional.forEach(function (el) {
            var show = el.getAttribute("data-show-for").split(" ").indexOf(type) !== -1;
            el.hidden = !show;
        });
        if (orgHint) {
            orgHint.textContent = ORG_TYPES.indexOf(type) !== -1 ? "" : type ? "(optional)" : "(not needed for individuals)";
        }
    }

    // US visitors pick a state from the list; everyone else types a region.
    function updateCountry() {
        var isUS = countrySelect.value === "United States";
        if (usState) usState.hidden = !isUS;
        if (otherRegion) otherRegion.hidden = isUS;
    }

    // Run once on load (to match any answers kept after an error) and on change.
    if (typeSelect) {
        typeSelect.addEventListener("change", updateType);
        updateType();
    }
    if (countrySelect) {
        countrySelect.addEventListener("change", updateCountry);
        updateCountry();
    }

    // After a failed submit, move focus to the error summary so screen readers announce it.
    var summary = document.getElementById("form-errors");
    if (summary) summary.focus();
})();
