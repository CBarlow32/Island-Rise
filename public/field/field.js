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
        "people-served": type === "people_served" || type === "visit",
        "employees": type === "business_metrics",
        "hours": type === "business_metrics",
        "revenue": type === "business_metrics"
    };

    Object.entries(fields).forEach(([id, visible]) => {
        const input = document.getElementById(id);
        const label = document.querySelector(`label[for="${id}"]`);

        input.hidden = !visible;
        input.disabled = !visible;
        input.required = visible && type !== "visit";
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

// Automatically assign the pillar based on the selected project
function updatePillar() {
    const project = document.getElementById("project");
    const pillar = document.getElementById("pillar");

    if (!project || !pillar) return;

    const selected = project.options[project.selectedIndex];

    pillar.value = selected?.dataset.pillar || "";
}

document.addEventListener("DOMContentLoaded", () => {
    const project = document.getElementById("project");

    if (project) {
        project.addEventListener("change", updatePillar);
        updatePillar();
    }
});

// Business metrics can only be recorded for businesses
function validateEntryType() {
    const project = document.getElementById("project");
    const entryType = document.getElementById("entry-type");

    if (!project || !entryType) return;

    const isBusiness = project.value.startsWith("business-");

    const businessOption = entryType.querySelector(
        'option[value="business_metrics"]'
    );

    businessOption.disabled = !isBusiness;
    businessOption.hidden = !isBusiness;

    // Reset an invalid selection when switching projects
    if (!isBusiness && entryType.value === "business_metrics") {
        entryType.value = "";
    }

    updateMetricFields();
}

// Update available entry types when selecting a project or business
document.addEventListener("DOMContentLoaded", () => {
    const project = document.getElementById("project");

    if (project) {
        project.addEventListener("change", validateEntryType);
        validateEntryType();
    }
});

// Convert optional numeric fields into numbers or null
function getNumericValue(formData, name) {
    const value = formData.get(name);

    return value === null || value === ""
        ? null
        : Number(value);
}

// Save a new field entry to the device
async function handleEntrySubmit(event) {
    event.preventDefault();

    const form = event.target;
    const status = document.getElementById("save-status");
    const button = document.getElementById("save-button");
    const formData = new FormData(form);

    // Collect selected photos and individual consent records
const files = Array.from(
    document.getElementById("photos").files
);

const needsConsent =
    files.length > 0 || formData.get("entry_type") === "story";

const consentRecords = [];

if (needsConsent) {
    const consent = document.getElementById("consent");
    const people = document.querySelectorAll(".consent-person");

    if (!consent.checked || people.length === 0) {
        status.textContent = "Please provide consent information.";
        return;
    }

    for (const person of people) {
        const name = person.querySelector(".person-name").value.trim();
        const isMinor = person.querySelector(".is-minor").checked;
        const guardian = person.querySelector(".guardian-name").value.trim();

        if (!name || (isMinor && !guardian)) {
            status.textContent = "Please complete all consent information.";
            return;
        }

        consentRecords.push({
            client_uuid: crypto.randomUUID(),
            person_name: name,
            is_minor: isMinor,
            guardian_name: isMinor ? guardian : null,
            given_at: new Date().toISOString()
        });
    }
}

    const selection = formData.get("project");
    const [type, id] = selection.split("-");

    // Match the PostgreSQL field_entry table
    const entry = {
        client_uuid: crypto.randomUUID(),

        project_id: type === "project" ? Number(id) : null,
        business_id: type === "business" ? Number(id) : null,

        project_name: document.getElementById("project")
            .selectedOptions[0].textContent.trim(),

        pillar_name: document.getElementById("pillar").value,

        entry_type: formData.get("entry_type"),
        entry_date: formData.get("entry_date"),

        latitude: getNumericValue(formData, "latitude"),
        longitude: getNumericValue(formData, "longitude"),

        people_served: getNumericValue(formData, "people_served"),
        employees: getNumericValue(formData, "employees"),
        hours_worked: getNumericValue(formData, "hours_worked"),
        monthly_revenue: getNumericValue(formData, "monthly_revenue"),

        note: formData.get("note") || null,

        recorded_at: new Date().toISOString(),
        version: 1,

        photos: [],
        consent_records: consentRecords,

        sync_status: "pending"
    };

    button.disabled = true;
    status.textContent = "Saving entry...";

    try {
    // Compress photos automatically before saving
    const descriptions = document.querySelectorAll(".photo-description");

    for (let i = 0; i < files.length; i++) {
        status.textContent =
            `Compressing photo ${i + 1} of ${files.length}...`;

        const description = descriptions[i]?.value.trim();

        if (!description) {
            throw new Error("Every photo requires a description.");
        }

        const compressed = await compressPhoto(files[i]);

        compressed.alt_text = description;

        entry.photos.push(compressed);
    }

    status.textContent = "Saving entry to device...";

    await saveOfflineEntry(entry);

        form.reset();
        document.getElementById("photo-details").replaceChildren();
        document.getElementById("consent-people").replaceChildren();
        document.getElementById("remove-photos").hidden = true;

        updateConsentSection();

        setEntryDate();
        updatePillar();
        validateEntryType();

        document.getElementById("gps-status").textContent =
            "Location not captured";

        status.textContent =
            "Entry saved on this device. Server sync is not available yet.";

    } catch (error) {
        console.error("Offline save failed:", error);

        status.textContent =
            "Unable to save entry. Please try again.";

    } finally {
        button.disabled = false;
    }
}

// Connect the form to IndexedDB
document.addEventListener("DOMContentLoaded", () => {
    const form = document.getElementById("entry-form");

    if (form) {
        form.addEventListener("submit", handleEntrySubmit);
    }
});

// Convert database entry types into readable labels
function formatEntryType(type) {
    const labels = {
        visit: "Project Visit",
        people_served: "People Served",
        business_metrics: "Business Metrics",
        story: "Story"
    };

    return labels[type] || type;
}

// Load entries from IndexedDB and display them
async function loadEntryHistory() {
    const list = document.getElementById("entry-list");

    if (!list) return;

    try {
        const entries = await getOfflineEntries();

        list.replaceChildren();

        if (entries.length === 0) {
            list.textContent = "No entries saved yet.";
            return;
        }

        // Display newest entries first
        entries.sort((a, b) =>
            new Date(b.recorded_at) - new Date(a.recorded_at)
        );

        entries.forEach(entry => {
            const card = document.createElement("article");
            card.className = "entry-card";

            const title = document.createElement("h3");
            title.textContent = entry.project_name;

            const type = document.createElement("p");
            type.textContent = formatEntryType(entry.entry_type);

            const date = document.createElement("p");
            date.textContent = entry.entry_date;

            const status = document.createElement("p");

            if (entry.sync_status === "synced") {
                status.className = "entry-status synced";
                status.textContent = "Submitted";
            } else {
                status.className = "entry-status pending";
                status.textContent = "Pending Sync";
            }

            card.append(title, type, date, status);

            if (entry.latitude == null || entry.longitude == null) {
                const warning = document.createElement("p");
                warning.className = "location-warning";
                warning.textContent = "GPS location missing";
                card.appendChild(warning);
            }

            list.appendChild(card);
        });

    } catch (error) {
        console.error("Unable to load entries:", error);
        list.textContent = "Unable to load saved entries.";
    }
}

document.addEventListener("DOMContentLoaded", loadEntryHistory);

// Update dashboard counts using locally stored entries
async function updateDashboardCounts() {
    const pendingCount = document.getElementById("pending-count");
    const submittedCount = document.getElementById("submitted-count");

    if (!pendingCount || !submittedCount) return;

    try {
        const entries = await getOfflineEntries();

        pendingCount.textContent = entries.filter(
            entry => entry.sync_status === "pending"
        ).length;

        submittedCount.textContent = entries.filter(
            entry => entry.sync_status === "synced"
        ).length;

    } catch (error) {
        console.error("Unable to load dashboard counts:", error);

        pendingCount.textContent = "Unavailable";
        submittedCount.textContent = "Unavailable";
    }
}

document.addEventListener("DOMContentLoaded", updateDashboardCounts);

// Compress a photo before saving it to the device
async function compressPhoto(file) {
    if (!file.type.startsWith("image/")) {
        throw new Error("Please select an image file.");
    }

    const image = await createImageBitmap(file);

    const maxDimension = 800;
    const maxBytes = 300000;

    const scale = Math.min(
        1,
        maxDimension / image.width,
        maxDimension / image.height
    );

    const canvas = document.createElement("canvas");

    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));

    const ctx = canvas.getContext("2d");

    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    image.close();

    let quality = 0.8;

    // Reduce image quality until the photo meets the size limit
    while (quality >= 0.1) {

        const blob = await new Promise(resolve => {
            canvas.toBlob(resolve, "image/webp", quality);
        });

        if (!blob) {
            throw new Error("Unable to compress photo.");
        }

        if (blob.size <= maxBytes) {
            return {
                client_uuid: crypto.randomUUID(),
                blob: blob,
                width_px: canvas.width,
                height_px: canvas.height,
                size_bytes: blob.size,
                mime_type: blob.type
            };
        }

        quality -= 0.1;
    }

    throw new Error("Photo could not be compressed below 300 KB.");
}

// Add an individual consent record
function addConsentPerson() {
    const container = document.getElementById("consent-people");

    const person = document.createElement("div");
    person.className = "consent-person";

    person.innerHTML = `
        <label>Person's Name
            <input type="text" class="person-name"
                   maxlength="100" required>
        </label>

        <label class="checkbox-label">
            <input type="checkbox" class="is-minor">
            This person is under 18
        </label>

        <div class="guardian-section" hidden>
            <label>Guardian's Name
                <input type="text" class="guardian-name"
                       maxlength="100" disabled>
            </label>
        </div>

        <button type="button" class="btn secondary remove-person">
            Remove Person
        </button>
    `;

    const minor = person.querySelector(".is-minor");
    const guardianSection = person.querySelector(".guardian-section");
    const guardianName = person.querySelector(".guardian-name");

    minor.addEventListener("change", () => {
        guardianSection.hidden = !minor.checked;
        guardianName.disabled = !minor.checked;
        guardianName.required = minor.checked;
    });

    person.querySelector(".remove-person")
        .addEventListener("click", () => {
            person.remove();
        });

    container.appendChild(person);
}

// Display consent fields when photos or stories are included
function updateConsentSection() {
    const photos = document.getElementById("photos");
    const entryType = document.getElementById("entry-type");
    const section = document.getElementById("consent-section");

    if (!photos || !section || !entryType) return;

    const needsConsent =
        photos.files.length > 0 || entryType.value === "story";

    section.hidden = !needsConsent;

    if (needsConsent &&
        document.getElementById("consent-people").children.length === 0) {
        addConsentPerson();
    }

    section.querySelectorAll("input").forEach(input => {
        const guardian = input.classList.contains("guardian-name");

        input.disabled = !needsConsent ||
            (guardian &&
             input.closest(".guardian-section").hidden);
    });

    document.getElementById("consent").required = needsConsent;
}

// Initialize consent controls
document.addEventListener("DOMContentLoaded", () => {
    const photos = document.getElementById("photos");
    const entryType = document.getElementById("entry-type");
    const addPerson = document.getElementById("add-person");

    if (!photos || !entryType || !addPerson) return;

    photos.addEventListener("change", updateConsentSection);
    entryType.addEventListener("change", updateConsentSection);
    addPerson.addEventListener("click", addConsentPerson);

    updateConsentSection();
});

// Allow staff to remove selected photos before saving
document.addEventListener("DOMContentLoaded", () => {
    const photos = document.getElementById("photos");
    const removeButton = document.getElementById("remove-photos");
    const photoStatus = document.getElementById("photo-status");

    if (!photos || !removeButton) return;

    photos.addEventListener("change", () => {
        removeButton.hidden = photos.files.length === 0;
    });

    removeButton.addEventListener("click", () => {
        // Clear selected photos
        photos.value = "";

        removeButton.hidden = true;

        document.getElementById("photo-details").replaceChildren();

        photoStatus.textContent =
            "Photos are automatically compressed to save mobile data.";

        // Hide consent section if no longer needed
        updateConsentSection();
    });
});

// Generate a description field for each selected photo
function updatePhotoDetails() {
    const photos = document.getElementById("photos");
    const details = document.getElementById("photo-details");

    if (!photos || !details) return;

    details.replaceChildren();

    Array.from(photos.files).forEach((file, index) => {
        const container = document.createElement("div");
        container.className = "photo-detail";

        const title = document.createElement("h3");
        title.textContent = `Photo ${index + 1}`;

        const filename = document.createElement("p");
        filename.textContent = file.name;

        const label = document.createElement("label");
        label.textContent = "Photo Description";
        label.htmlFor = `photo-description-${index}`;

        const input = document.createElement("input");
        input.type = "text";
        input.id = `photo-description-${index}`;
        input.className = "photo-description";
        input.placeholder = "Briefly describe the photo";
        input.maxLength = 250;
        input.required = true;

        container.append(title, filename, label, input);
        details.appendChild(container);
    });
}

// Update photo descriptions when files are selected
document.addEventListener("DOMContentLoaded", () => {
    const photos = document.getElementById("photos");

    if (photos) {
        photos.addEventListener("change", updatePhotoDetails);
    }
});
