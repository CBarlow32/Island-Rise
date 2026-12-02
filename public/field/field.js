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

function updateMetricFields() {
    const project = document.getElementById("project");
    const entryType = document.getElementById("entry-type");

    if (!project || !entryType) return;

    const selected = project.selectedOptions[0];
    const type = entryType.value;

    const isProject = project.value.startsWith("project-");
    const isBusiness = project.value.startsWith("business-");

    const peopleLabel = selected?.dataset.peopleLabel || "";
    const unitLabel = selected?.dataset.unitLabel || "";

    const showProjectMetrics =
        type === "people_served" || type === "visit";

    const showBusinessMetrics =
        isBusiness && type === "business_metrics";

    function setField(id, visible, required, labelText) {
        const input = document.getElementById(id);
        const label = document.querySelector(`label[for="${id}"]`);

        if (!input || !label) return;

        input.hidden = !visible;
        label.hidden = !visible;
        input.disabled = !visible;
        input.required = visible && required;

        if (labelText) {
            label.textContent = labelText.replace(
                /\b\w/g,
                character => character.toUpperCase()
            );
        }

        if (!visible) {
            input.value = "";
        }
    }

    setField(
        "people-served",
        isProject && showProjectMetrics && !!peopleLabel,
        type === "people_served" && !unitLabel,
        peopleLabel || "People Served"
    );

    setField(
        "units-completed",
        isProject && showProjectMetrics && !!unitLabel,
        type === "people_served" && !peopleLabel,
        unitLabel || "Units Completed"
    );

    setField("employees", showBusinessMetrics, true);
    setField("hours", showBusinessMetrics, true);
    setField("revenue", showBusinessMetrics, true);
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
            document.getElementById("location-source").value = "gps";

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
    // Require at least one metric for People Served entries
    if (formData.get("entry_type") === "people_served") {
    const people = getNumericValue(formData, "people_served");
    const units = getNumericValue(formData, "units_completed");

    if (people === null && units === null) {
        status.textContent = "Please enter at least one metric.";
        return;
    }
}

    // Collect selected photos and individual consent records
const files = Array.from(
    document.getElementById("photos").files
);

const photosWithPeople = Array.from(
    document.querySelectorAll(".photo-shows-people")
).some(checkbox => checkbox.checked);

const photosWithChildren = Array.from(
    document.querySelectorAll(".photo-shows-children")
).some(checkbox => checkbox.checked);

const needsConsent =
    photosWithPeople || formData.get("entry_type") === "story";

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
            client_uuid: person.dataset.consentUuid,
            person_name: name,
            is_minor: isMinor,
            guardian_name: isMinor ? guardian : null,
            given_at: new Date().toISOString(),

            photo_indexes: Array.from(
                person.querySelectorAll(".consent-photo-checkbox:checked")
            ).map(checkbox => Number(checkbox.value))
        });
    }
}

// Validate consent for each individual photo
const photoDetailsList = document.querySelectorAll(".photo-detail");

for (let i = 0; i < photoDetailsList.length; i++) {
    const photo = photoDetailsList[i];

    const showsPeople =
        photo.querySelector(".photo-shows-people").checked;

    const showsChildren =
        photo.querySelector(".photo-shows-children").checked;

    const linkedConsent = consentRecords.filter(
        person => person.photo_indexes.includes(i)
    );

    if (showsPeople && linkedConsent.length === 0) {
        status.textContent =
            `Photo ${i + 1} requires associated consent.`;
        return;
    }

    if (showsChildren) {
        const hasGuardianConsent = linkedConsent.some(
            person => person.is_minor && person.guardian_name
        );

        if (!hasGuardianConsent) {
            status.textContent =
                `Photo ${i + 1} requires guardian consent.`;
            return;
        }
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
        location_source: formData.get("location_source") || null,
        fallback_latitude: getNumericValue(
            new Map([["latitude",
                document.getElementById("project")
                    .selectedOptions[0].dataset.latitude || ""
            ]]),
            "latitude"
        ),

        fallback_longitude: getNumericValue(
            new Map([["longitude",
                document.getElementById("project")
                    .selectedOptions[0].dataset.longitude || ""
            ]]),
            "longitude"
        ),

        people_served: getNumericValue(formData, "people_served"),
        units_completed: getNumericValue(formData, "units_completed"),
        employees: getNumericValue(formData, "employees"),
        hours_worked: getNumericValue(formData, "hours_worked"),
        monthly_revenue: getNumericValue(formData, "monthly_revenue"),

        note: formData.get("note") || null,

        recorded_at: new Date().toISOString(),
        version: 1,

        photos: [],
        consent_records: consentRecords,

        sync_status: "pending",

        location_required:
            getNumericValue(formData, "latitude") === null ||
            getNumericValue(formData, "longitude") === null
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

        const photoDetails = document.querySelectorAll(".photo-detail")[i];

        compressed.alt_text = description;

        compressed.caption =
            photoDetails.querySelector(".photo-caption").value.trim() || null;

        compressed.shows_people =
            photoDetails.querySelector(".photo-shows-people").checked;

        compressed.shows_children =
            photoDetails.querySelector(".photo-shows-children").checked;

        // Link this photo to its associated consent records
        compressed.consent_uuids = consentRecords
            .filter(person => person.photo_indexes.includes(i))
            .map(person => person.client_uuid);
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

            const location = document.createElement("p");

            if (entry.latitude == null || entry.longitude == null) {
                location.className = "location-warning";
                location.textContent = "Location Required Before Sync";

            } else if (entry.location_source === "project_fallback") {
                location.className = "location-approximate";
                location.textContent = "Approximate Project or Business Location";

            } else if (entry.location_source === "gps") {
                location.className = "location-captured";
                location.textContent = "GPS Location Captured";

            } else {
                location.textContent = "Location Source Unknown";
            }

            card.appendChild(location);
            // Allow location correction for unsynced entries
            if (
                entry.sync_status === "pending" &&
                (entry.latitude == null || entry.longitude == null)
            ) {
                const locationButton = document.createElement("button");

                locationButton.type = "button";
                locationButton.className = "btn secondary";
                locationButton.textContent = "Assign Location";

                locationButton.addEventListener("click", () => {
                    assignMissingLocation(entry);
                });

                card.appendChild(locationButton);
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
    person.dataset.consentUuid = crypto.randomUUID();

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

        <div class="consent-photo-list">
            <label>Photos This Person Appears In</label>
            <div class="consent-photo-options"></div>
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
    updateConsentPhotoOptions();
}

// Display consent fields when photos or stories are included
function updateConsentSection() {
    const photos = document.getElementById("photos");
    const entryType = document.getElementById("entry-type");
    const section = document.getElementById("consent-section");

    if (!photos || !section || !entryType) return;

    // Check whether any selected photo contains people
    const photosWithPeople = Array.from(
        document.querySelectorAll(".photo-shows-people")
    ).some(checkbox => checkbox.checked);

    const needsConsent =
        photosWithPeople || entryType.value === "story";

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

    if (!needsConsent) {
        document.getElementById("consent").checked = false;
    }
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
        updateConsentPhotoOptions();
    });
});

function updatePhotoDetails() {
    const photos = document.getElementById("photos");
    const details = document.getElementById("photo-details");

    if (!photos || !details) return;

    details.replaceChildren();
    // Clear old consent associations when photos are replaced
    document.querySelectorAll(".consent-photo-options")
        .forEach(options => options.replaceChildren());

    const consent = document.getElementById("consent");

    if (consent) {
        consent.checked = false;
    }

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

        // Optional photo caption
        const captionLabel = document.createElement("label");
        captionLabel.textContent = "Photo Caption (Optional)";
        captionLabel.htmlFor = `photo-caption-${index}`;

        const caption = document.createElement("input");
        caption.type = "text";
        caption.id = `photo-caption-${index}`;
        caption.className = "photo-caption";
        caption.placeholder = "Caption for reports or the website";
        caption.maxLength = 200;

        // Does the photo contain people?
        const peopleLabel = document.createElement("label");
        peopleLabel.className = "checkbox-label";

        const showsPeople = document.createElement("input");
        showsPeople.type = "checkbox";
        showsPeople.className = "photo-shows-people";
        showsPeople.checked = true;

        peopleLabel.append(showsPeople, "Photo Contains People");

        // Does the photo contain children?
        const childrenLabel = document.createElement("label");
        childrenLabel.className = "checkbox-label";

        const showsChildren = document.createElement("input");
        showsChildren.type = "checkbox";
        showsChildren.className = "photo-shows-children";

        childrenLabel.append(showsChildren, "Photo Contains Children");

        // Children cannot be present if there are no people
        showsPeople.addEventListener("change", () => {
            childrenLabel.hidden = !showsPeople.checked;
            showsChildren.disabled = !showsPeople.checked;

            if (!showsPeople.checked) {
                showsChildren.checked = false;
            }

            updateConsentSection();
            updateConsentPhotoOptions();
        });

        container.append(
            title,
            filename,
            label,
            input,
            captionLabel,
            caption,
            peopleLabel,
            childrenLabel
        );

        details.appendChild(container);
    });

    updateConsentSection();
    updateConsentPhotoOptions();
}

// Update photo descriptions when files are selected
document.addEventListener("DOMContentLoaded", () => {
    const photos = document.getElementById("photos");

    if (photos) {
        photos.addEventListener("change", updatePhotoDetails);
    }
});

function updateConsentPhotoOptions() {
    const photos = document.querySelectorAll(".photo-detail");
    const people = document.querySelectorAll(".consent-person");

    people.forEach(person => {
        const options = person.querySelector(".consent-photo-options");
        const photoList = person.querySelector(".consent-photo-list");

        // Preserve existing selections
        const selected = Array.from(
            options.querySelectorAll("input:checked")
        ).map(input => input.value);

        options.replaceChildren();

        photos.forEach((photo, index) => {
            const showsPeople =
                photo.querySelector(".photo-shows-people").checked;

            if (!showsPeople) return;

            const label = document.createElement("label");
            label.className = "checkbox-label";

            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.className = "consent-photo-checkbox";
            checkbox.value = String(index);
            checkbox.checked = selected.includes(String(index));

            label.append(checkbox, `Photo ${index + 1}`);
            options.appendChild(label);
        });

        photoList.hidden = options.children.length === 0;
    });
}

function useFallbackLocation() {
    const project = document.getElementById("project");
    const status = document.getElementById("gps-status");
    const selected = project.selectedOptions[0];

    if (!project.value) {
        status.textContent = "Please select a project or business first.";
        return;
    }

    const latitude = selected.dataset.latitude;
    const longitude = selected.dataset.longitude;

    if (!latitude || !longitude) {
        status.textContent =
            "No predetermined location is available.";
        return;
    }

    const confirmed = confirm(
        "Use the selected project or business's approximate location?"
    );

    if (!confirmed) return;

    document.getElementById("latitude").value = latitude;
    document.getElementById("longitude").value = longitude;
    document.getElementById("location-source").value = "project_fallback";

    status.textContent =
        "Approximate project or business location assigned.";
}

document.addEventListener("DOMContentLoaded", () => {
    const button = document.getElementById("fallback-location-button");

    if (button) {
        button.addEventListener("click", useFallbackLocation);
    }
});

document.addEventListener("DOMContentLoaded", () => {
    const project = document.getElementById("project");

    if (!project) return;

    project.addEventListener("change", () => {
        const source = document.getElementById("location-source");

        if (source.value === "project_fallback") {
            document.getElementById("latitude").value = "";
            document.getElementById("longitude").value = "";

            source.value = "";

            document.getElementById("gps-status").textContent =
                "Project changed. Please capture or assign a location again.";
        }
    });
});

async function assignMissingLocation(entry) {
    if (entry.sync_status !== "pending") return;

    if (
        entry.fallback_latitude == null ||
        entry.fallback_longitude == null
    ) {
        alert("No approximate location is available for this entry.");
        return;
    }

    const confirmed = confirm(
        `Use the approximate location for ${entry.project_name}?`
    );

    if (!confirmed) return;

    const updatedEntry = {
        ...entry,
        latitude: entry.fallback_latitude,
        longitude: entry.fallback_longitude,
        location_source: "project_fallback",
        location_required: false
    };

    try {
        await saveOfflineEntry(updatedEntry);
        await loadEntryHistory();

    } catch (error) {
        console.error("Unable to assign location:", error);
        alert("Unable to save the location. Please try again.");
    }
}

// Register the service worker for offline access
if ("serviceWorker" in navigator) {
    window.addEventListener("load", async () => {
        try {
            const registration =
                await navigator.serviceWorker.register(
                    "/field/service-worker.js",
                    { scope: "/field/" }
                );

            console.log(
                "Field app service worker registered:",
                registration.scope
            );

        } catch (error) {
            console.error(
                "Service worker registration failed:",
                error
            );
        }
    });
}

// Sign out of the field application.
async function handleFieldLogout() {
    const button = document.getElementById("logout-button");
    const status = document.getElementById("logout-status");

    if (!navigator.onLine) {
        status.textContent = "Connect to the internet before signing out.";
        return;
    }

    button.disabled = true;
    status.textContent = "Signing out...";

    try {
        const response = await fetch("/field/logout", {
            method: "POST",
            credentials: "same-origin",
            headers: {
                "X-CSRF-Token": document.body.dataset.csrfToken
            }
        });

        if (!response.ok || response.redirected) {
            throw new Error("Logout failed.");
        }

        const result = await response.json();

        if (!result.success) {
            throw new Error("Logout failed.");
        }

        // Remove authenticated pages without deleting pending entries.
        const cacheNames = await caches.keys();

        for (const name of cacheNames) {
            if (name.startsWith("srca-field-")) {
                const cache = await caches.open(name);

                await cache.delete("/field/");
                await cache.delete("/field/new-entry");
                await cache.delete("/field/history");
            }
        }

        window.location.replace("/admin/login");

    } catch (error) {
        status.textContent =
            "Unable to complete sign out. Reconnect and try again.";

        button.disabled = false;
    }
}

document.addEventListener("DOMContentLoaded", () => {
    const logoutButton = document.getElementById("logout-button");

    if (logoutButton) {
        logoutButton.addEventListener("click", handleFieldLogout);
    }
});

// Synchronize pending field entries with PostgreSQL.
let syncInProgress = false;

async function syncPendingEntries() {
    const button = document.getElementById("sync-button");
    const status = document.getElementById("sync-status");

    if (syncInProgress) {
        return;
    }

    if (!navigator.onLine) {
        status.textContent = "You are offline. Entries remain saved on this device.";
        return;
    }

    syncInProgress = true;
    button.disabled = true;
    status.textContent = "Synchronizing entries...";

    let submitted = 0;
    let failed = 0;
    let skipped = 0;

    try {
        // Verify the current authenticated staff session.
        const sessionResponse = await fetch("/api/field/status", {
            credentials: "same-origin",
            cache: "no-store"
        });

        if (!sessionResponse.ok) {
            throw new Error("Please sign in again before synchronizing.");
        }

        const session = await sessionResponse.json();

        if (session.staff_id !== getCurrentStaffId()) {
            throw new Error("Staff account changed. Please reload the application.");
        }

        const entries = await getPendingEntries();

        for (const entry of entries) {

            // Leave entries with incomplete locations or unsupported
            // attachments pending until they can be fully synchronized.
            if (
                entry.location_required ||
                entry.latitude == null ||
                entry.longitude == null ||
                !Array.isArray(entry.photos) ||
                !Array.isArray(entry.consent_records) ||
                entry.photos.length > 0 ||
                entry.consent_records.length > 0 ||
                entry.entry_type === "story"
            ) {
                skipped++;
                continue;
            }

            try {
                const response = await fetch("/api/field/entries", {
                    method: "POST",
                    credentials: "same-origin",
                    headers: {
                        "Content-Type": "application/json",
                        "X-CSRF-Token": session.csrf_token
                    },
                    body: JSON.stringify(entry)
                });

                if (response.status === 401 || response.status === 403) {
                    throw new Error("Authentication or permission error.");
                }

                const result = await response.json();

                if (
                    !response.ok ||
                    !result.success ||
                    result.entry?.client_uuid !== entry.client_uuid
                ) {
                    throw new Error(result.error || "Synchronization failed.");
                }

                // Update the local record only after server confirmation.
                await saveOfflineEntry({
                    ...entry,
                    entry_id: result.entry.entry_id,
                    version: result.entry.version,
                    review_status: result.entry.review_status,
                    sync_status: "synced",
                    synced_at: new Date().toISOString()
                });

                submitted++;

            } catch (error) {
                console.error("Entry synchronization failed:", error.message);
                failed++;
            }
        }

        status.textContent =
            `${submitted} submitted, ${failed} failed, ${skipped} deferred.`;

    } catch (error) {
        status.textContent = error.message;

    } finally {
        syncInProgress = false;
        button.disabled = false;
        await updateDashboardCounts();
    }
}

// Connect the manual synchronization button.
document.addEventListener("DOMContentLoaded", () => {
    const syncButton = document.getElementById("sync-button");

    if (syncButton) {
        syncButton.addEventListener("click", syncPendingEntries);
    }
});