// Updates the Solomon-dollar amount as the visitor types.
// The rate was fetched by the server and put in data-rate, so no extra download is needed.
// Without JavaScript, the Convert button sends the amount to the server instead.
// Wrapped in a function so its variables don't leak into the page.
(function () {
    var form = document.querySelector(".converter");
    if (!form) return;

    var rate = parseFloat(form.getAttribute("data-rate"));
    var input = form.querySelector("#usd");
    var output = form.querySelector("[data-field=sbd]");
    if (!rate || !input || !output) return;

    form.classList.add("is-live");

    // Recalculate the SI$ amount; capped at one million US$ like the server.
    function update() {
        var usd = parseFloat(input.value);
        if (!isFinite(usd) || usd <= 0) {
            output.textContent = "SI$0";
            return;
        }
        usd = Math.min(usd, 1000000);
        output.textContent = "SI$" + Math.round(usd * rate).toLocaleString("en-US");
    }

    input.addEventListener("input", update);
    // With JavaScript running, the Convert button just updates the number
    // instead of reloading the page (saves data on slow connections).
    form.addEventListener("submit", function (e) {
        e.preventDefault();
        update();
    });
})();
