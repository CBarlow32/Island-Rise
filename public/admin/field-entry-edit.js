// "Edit field entry" page helpers: when staff pick a different project or
// business, relabel the number fields and offer to copy that place's location.
const place = document.querySelector("#entry-place");
const useLocation = document.querySelector("#copy-entry-location");

// Show the "use this place's location" button only if the place has saved
// coordinates, and use the program's own labels for the counts.
function updatePlace() {
    const { lat, lon, people, units } = place.selectedOptions[0].dataset;
    useLocation.hidden = !lat || !lon;
    document.querySelector("#label-people_served").textContent = people || "People served";
    document.querySelector("#label-units_completed").textContent = units || "Units completed";
}

// Fill in the selected place's coordinates and record that they came from the
// project or business, not GPS.
function copyLocation() {
    const { lat, lon } = place.selectedOptions[0].dataset;
    place.form.elements.latitude.value = lat;
    place.form.elements.longitude.value = lon;
    place.form.elements.location_source.value = "project_fallback";
}

place.addEventListener("change", () => {
    updatePlace();
    if (!useLocation.hidden && place.form.elements.location_source.value === "project_fallback") copyLocation();
});
useLocation.addEventListener("click", copyLocation);
updatePlace();
