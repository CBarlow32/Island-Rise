for (const button of document.querySelectorAll("[data-refresh-consents]")) {
    button.addEventListener("click", async () => {
        button.disabled = true;
        try {
            const response = await fetch("/admin/consents/options", { headers: { Accept: "application/json" } });
            if (!response.ok || !response.headers.get("content-type")?.includes("application/json")) throw new Error("Unable to refresh");
            const options = await response.json();
            const select = document.querySelector('select[name="consent_id"]');
            if (select) {
                const selected = select.value;
                select.replaceChildren(new Option("Choose a record", ""), ...options.map(o => new Option(o.label, o.value, false, o.value === selected)));
            }
            const group = document.querySelector(".consent-options");
            if (group) {
                const selected = new Set([...group.querySelectorAll('input[type="checkbox"]:checked')].map(input => input.value));
                group.querySelectorAll("label, p").forEach(element => element.remove());
                for (const option of options) {
                    const label = document.createElement("label");
                    label.className = "checkbox-label";
                    const input = document.createElement("input");
                    Object.assign(input, { type: "checkbox", name: "consent_ids", value: option.value, checked: selected.has(option.value) });
                    label.append(input, document.createTextNode(option.label));
                    group.append(label);
                }
            }
            button.textContent = "Consent list updated · refresh again";
        } catch (_) { button.textContent = "Unable to refresh · try again"; }
        finally { button.disabled = false; }
    });
}
