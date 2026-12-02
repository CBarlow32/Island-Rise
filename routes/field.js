const express = require("express");
const multer = require("multer");
const db = require("../db");
const { savePhoto, validatePhotoBuffer } = require("../services/photo-storage");

const router = express.Router();

// Configure compressed photo uploads.
const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 300000,
        files: 10,
        fields: 1,
        fieldSize: 100000,
        parts: 11
    },

    fileFilter: (req, file, callback) => {
        if (file.mimetype !== "image/webp") {
            return callback(new Error("Only WebP photos are supported."));
        }

        callback(null, true);
    }
});

// Protect requests that modify database records.
router.use((req, res, next) => {
    if (["GET", "HEAD"].includes(req.method)) {
        return next();
    }

    const expected = req.session.csrf;
    const actual = req.get("X-CSRF-Token");

    if (!expected || actual !== expected) {
        return res.status(403).json({
            error: "Invalid security token."
        });
    }

    next();
});

// Verify the authenticated field API connection.
router.get("/status", (req, res) => {
    res.json({
        status: "ready",
        staff_id: req.staff.staff_id,
        role: req.staff.role_name,
        csrf_token: req.session.csrf
    });
});

// Validate basic field entry data before synchronization.
function validateEntry(entry) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return "Invalid entry data.";
    }

    // Every offline entry must have a unique UUID.
    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(entry.client_uuid || "")) {
        return "Invalid entry UUID.";
    }

    // An entry must belong to exactly one project or business.
    const validId = id =>
        Number.isInteger(id) && id > 0 && id <= 2147483647;

    const hasProject = validId(entry.project_id);
    const hasBusiness = validId(entry.business_id);

    if (
        hasProject === hasBusiness ||
        (entry.project_id != null && !hasProject) ||
        (entry.business_id != null && !hasBusiness)
    ) {
        return "Select exactly one project or business.";
    }

    const allowedTypes = [
        "visit",
        "people_served",
        "business_metrics",
        "story"
    ];

    if (!allowedTypes.includes(entry.entry_type)) {
        return "Invalid entry type.";
    }

    if (entry.entry_type === "business_metrics" && !hasBusiness) {
        return "Business metrics require a business.";
    }

    // Validate the entry date.
    if (
        typeof entry.entry_date !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(entry.entry_date)
    ) {
        return "Invalid entry date.";
    }

    const date = new Date(entry.entry_date);

    if (
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== entry.entry_date
    ) {
        return "Invalid entry date.";
    }

    // Coordinates are required before synchronization.
    if (
        !Number.isFinite(entry.latitude) ||
        !Number.isFinite(entry.longitude) ||
        entry.latitude < -90 ||
        entry.latitude > 90 ||
        entry.longitude < -180 ||
        entry.longitude > 180
    ) {
        return "Valid location coordinates are required.";
    }

    if (!["gps", "project_fallback"].includes(entry.location_source)) {
        return "Invalid location source.";
    }

    // Validate whole-number metrics.
    const integerFields = [
        "people_served",
        "units_completed",
        "employees"
    ];

    for (const field of integerFields) {
        if (
            entry[field] != null &&
            (
                !Number.isInteger(entry[field]) ||
                entry[field] < 0 ||
                entry[field] > 2147483647
            )
        ) {
            return `Invalid ${field}.`;
        }
    }

    // Validate decimal metrics.
    const decimalLimits = {
        hours_worked: 999999.9,
        monthly_revenue: 9999999999.99
    };

    for (const field of Object.keys(decimalLimits)) {
        if (
            entry[field] != null &&
            (
                !Number.isFinite(entry[field]) ||
                entry[field] < 0 ||
                entry[field] > decimalLimits[field]
            )
        ) {
            return `Invalid ${field}.`;
        }
    }

    // Validate notes and recording timestamp.
    if (
        entry.note != null &&
        (typeof entry.note !== "string" || entry.note.length > 10000)
    ) {
        return "Invalid entry notes.";
    }

    if (
        typeof entry.recorded_at !== "string" ||
        !Number.isFinite(Date.parse(entry.recorded_at))
    ) {
        return "Invalid recording timestamp.";
    }

    return null;
}

// Synchronize a locally saved field entry.
router.post("/entries", async (req, res) => {
    const entry = req.body;

    // Validate the submitted entry.
    const validationError = validateEntry(entry);

    if (validationError) {
        return res.status(400).json({
            error: validationError
        });
    }

    // Prevent submissions under another staff member's identity.
    if (entry.recorded_by !== req.staff.staff_id) {
        return res.status(403).json({
            error: "This entry belongs to another staff member."
        });
    }

    // Photos, stories and consent records will be handled separately.
    if (
        !Array.isArray(entry.photos) ||
        !Array.isArray(entry.consent_records) ||
        entry.photos.length > 0 ||
        entry.consent_records.length > 0 ||
        entry.entry_type === "story"
    ) {
        return res.status(400).json({
            error: "This entry requires additional synchronization support."
        });
    }

    try {
        const result = await db.transaction(async trx => {

            // Only insert approved fields from the request.
            const data = {
                client_uuid: entry.client_uuid,
                project_id: entry.project_id ?? null,
                business_id: entry.business_id ?? null,
                entry_type: entry.entry_type,
                entry_date: entry.entry_date,
                latitude: entry.latitude,
                longitude: entry.longitude,
                location_source: entry.location_source,
                people_served: entry.people_served ?? null,
                units_completed: entry.units_completed ?? null,
                employees: entry.employees ?? null,
                hours_worked: entry.hours_worked ?? null,
                monthly_revenue: entry.monthly_revenue ?? null,
                note: entry.note ?? null,
                recorded_by: req.staff.staff_id,
                recorded_at: entry.recorded_at,
                version: 1,
                review_status: "pending"
            };

            // Insert once, even if synchronization is retried.
            const [created] = await trx("srca.field_entry")
                .insert(data)
                .onConflict("client_uuid")
                .ignore()
                .returning([
                    "entry_id",
                    "client_uuid",
                    "version",
                    "review_status"
                ]);

            if (created) {
                return {
                    status: 201,
                    entry: created
                };
            }

// Check whether the entry was previously synchronized.
const existing = await trx("srca.field_entry")
    .where({
        client_uuid: entry.client_uuid,
        recorded_by: req.staff.staff_id
    })
    .first()
    .forUpdate();

if (!existing) {
    return {
        status: 409,
        error: "Entry UUID conflict."
    };
}

// Compare numeric values using database precision.
const sameNumber = (a, b, decimals = 0) => {
    if (a == null || b == null) {
        return a == null && b == null;
    }

    return Number(a).toFixed(decimals) ===
           Number(b).toFixed(decimals);
};

// Check whether the submitted data matches the saved record.
const identical =
    existing.project_id === data.project_id &&
    existing.business_id === data.business_id &&
    existing.entry_type === data.entry_type &&
    new Date(existing.entry_date).getTime() ===
        new Date(data.entry_date + "T00:00:00").getTime() &&
    sameNumber(existing.latitude, data.latitude, 6) &&
    sameNumber(existing.longitude, data.longitude, 6) &&
    existing.location_source === data.location_source &&
    sameNumber(existing.people_served, data.people_served) &&
    sameNumber(existing.units_completed, data.units_completed) &&
    sameNumber(existing.employees, data.employees) &&
    sameNumber(existing.hours_worked, data.hours_worked, 1) &&
    sameNumber(existing.monthly_revenue, data.monthly_revenue, 2) &&
    existing.note === data.note &&
    new Date(existing.recorded_at).getTime() ===
        new Date(data.recorded_at).getTime();

// Confirm an identical entry without inserting it again.
if (identical) {
    return {
        status: 200,
        entry: {
            entry_id: existing.entry_id,
            client_uuid: existing.client_uuid,
            version: existing.version,
            review_status: existing.review_status
        }
    };
}

// Preserve the existing database record.
return {
    status: 409,
    error: "Entry conflict: submitted data differs from the saved record."
};
        });

        if (result.error) {
            return res.status(result.status).json({
                error: result.error
            });
        }

        return res.status(result.status).json({
            success: true,
            entry: result.entry
        });

    } catch (error) {
        console.error("Field synchronization failed:", error.code);

        if (error.code === "23503") {
            return res.status(400).json({
                error: "The selected project or business no longer exists."
            });
        }

        return res.status(500).json({
            error: "Unable to synchronize entry."
        });
    }
});

// Validate uploaded photos and their associated metadata.
function validatePhotos(photos, files) {
    if (!Array.isArray(photos) || photos.length > 10) {
        return "Invalid photo list.";
    }

    if (!Array.isArray(files) || photos.length !== files.length) {
        return "Photo files do not match photo metadata.";
    }

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const seen = new Set();

    for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const file = files[i];

        if (!photo || typeof photo !== "object" || Array.isArray(photo)) {
            return "Invalid photo metadata.";
        }

        if (
            typeof photo.client_uuid !== "string" ||
            !uuidPattern.test(photo.client_uuid)
        ) {
            return "Invalid photo UUID.";
        }

        const uuid = photo.client_uuid.toLowerCase();

        if (seen.has(uuid)) {
            return "Duplicate photo UUID.";
        }

        seen.add(uuid);

        if (
            photo.mime_type !== "image/webp" ||
            file.mimetype !== "image/webp"
        ) {
            return "Invalid photo format.";
        }

        try {
            validatePhotoBuffer(file.buffer);
        } catch (error) {
            return error.message;
        }

        if (photo.size_bytes !== file.buffer.length) {
            return "Photo size does not match uploaded file.";
        }

        if (
            !Number.isInteger(photo.width_px) ||
            photo.width_px < 1 ||
            photo.width_px > 800 ||
            !Number.isInteger(photo.height_px) ||
            photo.height_px < 1 ||
            photo.height_px > 800
        ) {
            return "Invalid photo dimensions.";
        }

        if (
            typeof photo.alt_text !== "string" ||
            !photo.alt_text.trim() ||
            photo.alt_text.length > 250
        ) {
            return "A valid photo description is required.";
        }

        if (
            photo.caption != null &&
            (
                typeof photo.caption !== "string" ||
                photo.caption.length > 200
            )
        ) {
            return "Invalid photo caption.";
        }

        if (
            typeof photo.shows_people !== "boolean" ||
            typeof photo.shows_children !== "boolean"
        ) {
            return "Invalid photo consent flags.";
        }

        if (photo.shows_children && !photo.shows_people) {
            return "Photos showing children must be marked as showing people.";
        }

        if (
            !Array.isArray(photo.consent_uuids) ||
            !photo.consent_uuids.every(id =>
                typeof id === "string" && uuidPattern.test(id)
            )
        ) {
            return "Invalid photo consent references.";
        }

        if (photo.shows_people && photo.consent_uuids.length === 0) {
            return "Photos showing people require consent.";
        }
    }

    return null;
}

module.exports = router;