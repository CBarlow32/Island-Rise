const place = document.querySelector("#entry-place");
const useLocation = document.querySelector("#copy-entry-location");

function updatePlace() {
    const { lat, lon, people, units } = place.selectedOptions[0].dataset;
    useLocation.hidden = !lat || !lon;
    document.querySelector("#label-people_served").textContent = people || "People served";
    document.querySelector("#label-units_completed").textContent = units || "Units completed";
}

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
