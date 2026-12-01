// Display the device's reported network connection status
function updateConnectionStatus() {
    const status = document.getElementById("connection-status");

    if (!status) return;

    if (navigator.onLine) {
        status.textContent = "Online";
        status.className = "connection-status online";
    } else {
        status.textContent = "Offline — working locally";
        status.className = "connection-status offline";
    }
}

// Update the status whenever connectivity changes
window.addEventListener("online", updateConnectionStatus);
window.addEventListener("offline", updateConnectionStatus);

// Check connectivity when the application opens
document.addEventListener("DOMContentLoaded", updateConnectionStatus);

// Automatically populate today's local date
function setEntryDate() {
    const dateInput = document.getElementById("entry-date");

    if (!dateInput) return;

    const today = new Date();
    const year = today.getFullYear();
    const month = String(today.getMonth() + 1).padStart(2, "0");
    const day = String(today.getDate()).padStart(2, "0");

    dateInput.value = `${year}-${month}-${day}`;
}

// Show only the metrics relevant to the entry type
function updateMetricFields() {
    const entryType = document.getElementById("entry-type");

    if (!entryType) return;

    const type = entryType.value;

    const fields = {
        "people-served": type === "people-served",
        "employees": type === "business-metrics",
        "hours": type === "business-metrics",
        "revenue": type === "business-metrics"
    };

    Object.entries(fields).forEach(([id, visible]) => {
        const input = document.getElementById(id);
        const label = document.querySelector(`label[for="${id}"]`);

        input.hidden = !visible;
        input.disabled = !visible;
        input.required = visible;
        label.hidden = !visible;
    });
}

// Capture the device's GPS coordinates
function captureLocation() {
    const status = document.getElementById("gps-status");
    const button = document.getElementById("gps-button");

    if (!navigator.geolocation) {
        status.textContent = "GPS is not supported on this device.";
        return;
    }

    status.textContent = "Finding location...";
    button.disabled = true;

    navigator.geolocation.getCurrentPosition(
        (position) => {
            const latitude = position.coords.latitude;
            const longitude = position.coords.longitude;

            document.getElementById("latitude").value = latitude;
            document.getElementById("longitude").value = longitude;

            status.textContent =
                `Location captured: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;

            button.disabled = false;
        },
        (error) => {
            status.textContent =
                "Location unavailable. You can try again or continue without GPS.";

            button.disabled = false;
        },
        {
            enableHighAccuracy: true,
            timeout: 20000,
            maximumAge: 0
        }
    );
}

// Initialize the new entry form
document.addEventListener("DOMContentLoaded", () => {
    setEntryDate();
    updateMetricFields();

    const entryType = document.getElementById("entry-type");
    const gpsButton = document.getElementById("gps-button");

    if (entryType) {
        entryType.addEventListener("change", updateMetricFields);
    }

    if (gpsButton) {
        gpsButton.addEventListener("click", captureLocation);
    }
});