// Consent dialog on the photo and story editors: lets staff record a new
// consent without leaving the page, then selects it in the form.
// Without JavaScript the "Record consent" link opens the full form instead.
const trigger = document.querySelector("[data-record-consent]");
const dialog = document.querySelector("[data-consent-dialog]");

if (dialog && trigger) {
    const form = dialog.querySelector("form");
    const error = dialog.querySelector('[role="alert"]');
    const status = document.querySelector("[data-consent-status]");
    const submit = form.querySelector('[type="submit"]');
    const guardian = form.elements.guardian_name;

    // Show the button (it starts hidden so it never appears without JavaScript).
    trigger.hidden = false;
    trigger.addEventListener("click", () => dialog.showModal());
    dialog.querySelector("[data-cancel]").addEventListener("click", () => dialog.close());
    // A child's consent needs a guardian's name.
    form.elements.is_minor.addEventListener("change", () => { guardian.required = form.elements.is_minor.checked; });
    dialog.addEventListener("cancel", event => { if (submit.disabled) event.preventDefault(); });
    // Send the dialog form in the background and ask for JSON back.
    form.addEventListener("submit", async event => {
        event.preventDefault();
        if (submit.disabled) return;
        submit.disabled = true;
        const cancel = dialog.querySelector("[data-cancel]");
        cancel.disabled = true;
        error.hidden = true;
        try {
            const response = await fetch(form.action, {
                method: "POST", headers: { Accept: "application/json" },
                body: new URLSearchParams(new FormData(form))
            });
            if (!response.headers.get("content-type")?.includes("application/json")) throw new Error("Check your staff session before trying again.");
            const record = await response.json();
            if (!response.ok) throw new Error(record.error || "Unable to save consent.");
            // Stories use a dropdown (one consent); photos use checkboxes (one per person).
            const select = document.querySelector('select[name="consent_id"]');
            if (select) {
                select.add(new Option(record.label, record.value, false, true));
            } else {
                const group = document.querySelector(".consent-options");
                const input = document.createElement("input");
                Object.assign(input, { type: "checkbox", name: "consent_ids", value: record.value, checked: true });
                const label = document.createElement("label");
                label.className = "checkbox-label";
                label.append(input, document.createTextNode(record.label));
                group.append(label);
                group.querySelector("[data-empty-consents]")?.remove();
            }
            status.textContent = "Selected " + record.label + ". Save the draft to keep this link.";
            form.reset();
            guardian.required = false;
            dialog.close();
        } catch (problem) {
            error.textContent = problem.message;
            error.hidden = false;
        } finally {
            submit.disabled = false;
            cancel.disabled = false;
        }
    });
}
