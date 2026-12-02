const draft = document.querySelector("#layout-draft");
const dialog = document.querySelector("#layout-dialog");
const fieldSelect = document.querySelector("#layout-fields");
const valueInput = document.querySelector("#layout-value");
const targets = document.querySelectorAll("[data-copy-field], [data-copy-list]");
let selectedField;
let dirty = false;

function openField(key) {
    selectedField = draft.elements.namedItem(key);
    if (!selectedField) return;
    document.querySelector("#layout-label").textContent = selectedField.dataset.group + " · " + selectedField.dataset.label;
    valueInput.value = selectedField.value;
    valueInput.maxLength = selectedField.maxLength;
    valueInput.required = selectedField.dataset.required === "true";
    valueInput.setCustomValidity("");
    dialog.returnValue = "cancel";
    dialog.showModal();
    valueInput.focus();
}

for (const target of targets) {
    const key = target.dataset.copyField || target.dataset.copyList;
    target.addEventListener("click", () => openField(key));
}
fieldSelect.addEventListener("change", () => {
    if (fieldSelect.value) openField(fieldSelect.value);
    fieldSelect.value = "";
});
valueInput.addEventListener("input", () => valueInput.setCustomValidity(""));
dialog.querySelector("form").addEventListener("submit", event => {
    if (event.submitter?.value === "apply" && valueInput.required && !valueInput.value.trim()) {
        event.preventDefault();
        valueInput.setCustomValidity("Enter some text for this field.");
        valueInput.reportValidity();
    }
});
dialog.addEventListener("close", () => {
    if (dialog.returnValue !== "apply") return;
    const text = valueInput.value.trim();
    if (text === selectedField.value) return;
    selectedField.value = text;
    dirty = true;
    const extra = document.querySelector("#layout-extra");
    if (extra) extra.hidden = !draft.elements.extra_heading.value && !draft.elements.extra_body.value;
    for (const target of targets) {
        if (target.dataset.copyField === selectedField.name) target.textContent = text;
        if (target.dataset.copyList === selectedField.name) {
            const entries = text.split(/\r?\n/).filter(Boolean).map(line => {
                const li = document.createElement("li");
                li.textContent = line;
                return li;
            });
            target.replaceChildren(...entries);
        }
    }
});
window.addEventListener("beforeunload", event => {
    if (dirty) { event.preventDefault(); event.returnValue = ""; }
});
draft.addEventListener("submit", () => { dirty = false; });
