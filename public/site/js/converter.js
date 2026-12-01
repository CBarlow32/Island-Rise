// Updates the Solomon-dollar amount as the visitor types.
// The rate was fetched by the server and put in data-rate, so no extra download is needed.
// Without JavaScript, the Convert button sends the amount to the server instead.
(function () {
    var form = document.querySelector(".converter");
    if (!form) return;

    var rate = parseFloat(form.getAttribute("data-rate"));
    var input = form.querySelector("#usd");
    var output = form.querySelector("[data-field=sbd]");
    if (!rate || !input || !output) return;

    form.classList.add("is-live");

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
    form.addEventListener("submit", function (e) {
        e.preventDefault();
        update();
    });
})();
