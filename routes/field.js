// =====================================================================
// routes/field.js: the field app's sync API, mounted at /api/field.
// Field officers record entries on their phones with no signal; the phone
// keeps them and sends them here when a connection returns (see
// public/field/field.js). The brief's acceptance test is "10 entries with
// photos in airplane mode, reconnect, and see all of them in the admin site
// with nothing lost or duplicated", so every rule below is about that:
//   * each entry carries a client_uuid made on the phone, so a retried sync
//     is recognised instead of saved twice;
//   * an identical retry is answered "already saved" (200);
//   * a different version of the same entry is never overwritten: both
//     versions are kept as a conflict for staff to choose between;
//   * entries arrive as "pending" and only count publicly once approved.
// index.js checks sign-in and role before any route here runs.
// =====================================================================
const express = require("express");
const multer = require("multer");
const db = require("../db");
const {
    savePhoto,
    validatePhotoBuffer,
    photoMatches,
    saveConflictPhoto
} = require("../services/photo-storage");

// Every route below attaches to this router; index.js mounts it.
const router = express.Router();

// ---- OKR KR1: log every sync attempt (srca.sync_event) --------------------
// Runs after each POST /entries or /entries/with-photos response, from the
// status code the endpoint already sends, so the sync code itself is unchanged:
//   201 new entry saved -> accepted     200 identical retry -> duplicate
//   409 with conflict_id -> conflict    other 4xx -> invalid    5xx -> error
// Logging is best effort: it never changes or delays the response, and a
// failure here (for example the table not migrated yet) is only logged.
// Attempts that never reach the server (no signal) can't be counted here.
const SYNC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Turns the response status into the outcome stored in sync_event.
function syncOutcome(status, body) {
    if (status === 201) return "accepted";
    if (status === 200) return "duplicate";
    if (status === 409 && body && body.conflict_id) return "conflict";
    if (status >= 500) return "error";
    return "invalid";
}
// Reads the entry's client_uuid from either kind of request (plain JSON, or
// the multipart photo upload where the entry is a JSON text field).
function syncClientUuid(req) {
    let entry = req.body;
    if (entry && typeof entry.entry === "string") {
        try { entry = JSON.parse(entry.entry); } catch (_) { return null; }
    }
    const uuid = entry && entry.client_uuid;
    return typeof uuid === "string" && SYNC_UUID.test(uuid) ? uuid.toLowerCase() : null;
}
// Wraps res.json so the outcome logger can see the body that was sent.
router.use("/entries", (req, res, next) => {
    if (req.method !== "POST" || !["/", "/with-photos"].includes(req.path)) return next();
    let body = null;
    const json = res.json.bind(res);
    res.json = payload => { body = payload; return json(payload); };
    res.on("finish", () => {
        const clientUuid = syncClientUuid(req);
        if (!clientUuid || res.statusCode === 401) return; // no entry id, or not signed in
        const entryId = body && body.entry && Number.isInteger(body.entry.entry_id) ? body.entry.entry_id : null;
        db("srca.sync_event").insert({
            client_uuid: clientUuid,
            entry_id: entryId,
            outcome: syncOutcome(res.statusCode, body),
            staff_id: req.staff ? req.staff.staff_id : null,
            detail: body && body.error ? String(body.error).slice(0, 200) : null
        }).catch(error => console.error("Sync attempt not logged (OKR KR1):", error.message));
    });
    next();
});

// Configure compressed photo uploads.
// Photos are compressed on the phone before upload (WebP, max 800 px), so
// each file must be small: at most 300 KB, 10 photos per entry, plus one
// field holding the entry's JSON. Anything bigger is refused early.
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
// The phone calls this to check it is signed in and to get the CSRF token
// it must send with every sync request.
router.get("/status", (req, res) => {
    res.json({
        status: "ready",
        staff_id: req.staff.staff_id,
        role: req.staff.role_name,
        csrf_token: req.session.csrf
    });
});

// Validate basic field entry data before synchronization.
// Returns an error message, or null when the entry is valid. The server
// re-checks everything the phone sends, because a phone could be modified.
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
// Entries without photos or consent records arrive here as plain JSON.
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
        // Everything happens in one transaction: either the entry is fully saved or
        // nothing is.
        const result = await db.transaction(async trx => {

        // Only insert approved fields from the request.
        const data = buildEntryData(entry, req.staff.staff_id);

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

// No row was inserted, so this client_uuid already exists.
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

// Check whether the existing entry contains photos.
const existingPhoto = await trx("srca.photo")
    .where({ entry_id: existing.entry_id })
    .first();

// Photo entries must be retried through the multipart endpoint.
if (existingPhoto || existing.entry_type === "story") {
    return {
        status: 409,
        error: "Entry requires attachment synchronization."
    };
}

// Check whether the submitted data matches the saved record.
const identical = entriesMatch(existing, data);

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

// Preserve the conflicting version separately.
const conflictId = await recordEntryConflict(
    trx,
    existing,
    {
        ...data,
        version: entry.version ?? 1
    },
    req.staff.staff_id
);

return {
    status: 409,
    conflict_id: conflictId,
    error: "Entry conflict: both versions have been preserved."
};
        });

        // Send the outcome back to the phone, which marks the entry as synced or
        // shows the conflict.
        if (result.error) {
            return res.status(result.status).json({
                error: result.error,
                conflict_id: result.conflict_id ?? null
            });
        }
        return res.status(result.status).json({
            success: true,
            entry: result.entry
        });

    } catch (error) {
        console.error("Field synchronization failed:", error.code);

        // 23503 = foreign key error: the project or business was removed.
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

// Validate consent records and their photo associations.
function validateConsentRecords(consents, photos) {
    if (!Array.isArray(consents) || consents.length > 100) {
        return "Invalid consent records.";
    }

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const consentMap = new Map();

    for (const consent of consents) {
        if (!consent || typeof consent !== "object") {
            return "Invalid consent record.";
        }

        if (
            typeof consent.client_uuid !== "string" ||
            !uuidPattern.test(consent.client_uuid)
        ) {
            return "Invalid consent UUID.";
        }

        const uuid = consent.client_uuid.toLowerCase();

        if (consentMap.has(uuid)) {
            return "Duplicate consent UUID.";
        }

        if (
            typeof consent.person_name !== "string" ||
            !consent.person_name.trim() ||
            consent.person_name.length > 100
        ) {
            return "A valid person name is required.";
        }

        if (typeof consent.is_minor !== "boolean") {
            return "Invalid minor consent flag.";
        }

        if (
            consent.guardian_name != null &&
            (
                typeof consent.guardian_name !== "string" ||
                consent.guardian_name.length > 100
            )
        ) {
            return "Invalid guardian name.";
        }

        if (
            consent.is_minor &&
            !consent.guardian_name?.trim()
        ) {
            return "Guardian consent is required for minors.";
        }

        if (
            typeof consent.given_at !== "string" ||
            !Number.isFinite(Date.parse(consent.given_at))
        ) {
            return "Invalid consent timestamp.";
        }

        if (
            !Array.isArray(consent.photo_indexes) ||
            !consent.photo_indexes.every(index =>
                Number.isInteger(index) &&
                index >= 0 &&
                index < photos.length
            ) ||
            new Set(consent.photo_indexes).size !==
                consent.photo_indexes.length
        ) {
            return "Invalid consent photo associations.";
        }

        consentMap.set(uuid, consent);
    }

    // Verify that every photo has valid consent associations.
    for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];

        const linkedIds = photo.consent_uuids.map(
            uuid => uuid.toLowerCase()
        );

        if (new Set(linkedIds).size !== linkedIds.length) {
            return "Duplicate photo consent association.";
        }

        const linkedConsents = [];

        for (const uuid of linkedIds) {
            const consent = consentMap.get(uuid);

            if (!consent) {
                return "Photo references an unknown consent record.";
            }

            if (!consent.photo_indexes.includes(i)) {
                return "Photo consent associations do not match.";
            }

            linkedConsents.push(consent);
        }

        if (photo.shows_people && linkedConsents.length === 0) {
            return "Photos showing people require consent.";
        }

        if (!photo.shows_people && linkedConsents.length > 0) {
            return "Unexpected consent for a photo without people.";
        }

        if (
            photo.shows_children &&
            !linkedConsents.some(consent =>
                consent.is_minor &&
                consent.guardian_name?.trim()
            )
        ) {
            return "Photos showing children require guardian consent.";
        }
    }

    // Verify associations in the opposite direction.
    for (const [uuid, consent] of consentMap) {
        for (const index of consent.photo_indexes) {
            if (!photos[index].consent_uuids.some(
                id => id.toLowerCase() === uuid
            )) {
                return "Missing photo consent association.";
            }
        }
    }

    return null;
}

// Save photo metadata, consent records and their relationships.
async function insertPhotoRecords(
    trx,
    entryId,
    entry,
    storedPhotos,
    staffId
) {
    const consentMap = new Map();

    // Insert individual and guardian consent records.
    for (const consent of entry.consent_records) {
        const [created] = await trx("srca.consent")
            .insert({
                person_name: consent.person_name.trim(),
                is_minor: consent.is_minor,
                guardian_name: consent.guardian_name?.trim() || null,
                given_at: consent.given_at,
                recorded_by: staffId
            })
            .returning("consent_id");

        consentMap.set(
            consent.client_uuid.toLowerCase(),
            created.consent_id
        );
    }

    const savedPhotos = [];

    // Insert metadata for each successfully stored photo.
    for (let i = 0; i < entry.photos.length; i++) {
        const photo = entry.photos[i];
        const stored = storedPhotos[i];

        const [created] = await trx("srca.photo")
            .insert({
                entry_id: entryId,
                project_id: entry.project_id ?? null,
                business_id: entry.business_id ?? null,
                client_uuid: photo.client_uuid,
                storage_key: stored.storage_key,
                original_file: `${photo.client_uuid}.webp`,
                caption: photo.caption || null,
                shows_people: photo.shows_people,
                shows_children: photo.shows_children,
                width_px: photo.width_px,
                size_bytes: stored.size_bytes,
                alt_text: photo.alt_text.trim()
            })
            .returning([
                "photo_id",
                "client_uuid",
                "storage_key"
            ]);

        // Connect the photo to its individual consent records.
        for (const uuid of photo.consent_uuids) {
            const consentId = consentMap.get(
                uuid.toLowerCase()
            );

            if (!consentId) {
                throw new Error("Missing consent association.");
            }

            await trx("srca.photo_consent").insert({
                photo_id: created.photo_id,
                consent_id: consentId
            });
        }

        savedPhotos.push(created);
    }

    // Save story information when the entry is a story.
    if (entry.entry_type === "story") {

        const consentId = consentMap.get(
            entry.story_consent_uuid.toLowerCase()
        );

        if (!consentId) {
            throw new Error("Missing primary story consent.");
        }

        await trx("srca.story").insert({
            entry_id: entryId,
            consent_id: consentId,
            title: entry.story_title.trim(),
            body: entry.story_body.trim(),
            status: "draft"
        });
    }

    return savedPhotos;
}

// Prepare field entry data for database insertion.
function buildEntryData(entry, staffId) {
    return {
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
        recorded_by: staffId,
        recorded_at: entry.recorded_at,
        form_started_at: formStartedAt(entry),
        version: 1,
        review_status: "pending"
    };
}

// OKR KR1 (time to record a visit): when the field worker started filling in
// the form, set by the phone. Kept only if it is a real time, no later than
// when the entry was saved, and within 24 hours of it; otherwise left empty,
// so a wrong phone clock can't produce a nonsense duration.
function formStartedAt(entry) {
    const started = Date.parse(entry.form_started_at);
    const recorded = Date.parse(entry.recorded_at);
    if (!Number.isFinite(started) || !Number.isFinite(recorded)) return null;
    if (started > recorded || recorded - started > 24 * 60 * 60 * 1000) return null;
    return new Date(started).toISOString();
}

// Synchronize a field entry with photos and consent records.
// Entries with photos arrive as a multipart upload: the entry JSON plus the
// photo files. multer reads the files into memory for checking.
router.post("/entries/with-photos", (req, res) => {

    upload.array("photos", 10)(req, res, async uploadError => {

        if (uploadError) {
            return res.status(400).json({
                error: uploadError.message
            });
        }

        let entry;

        try {
            entry = JSON.parse(req.body.entry);
        } catch (error) {
            return res.status(400).json({
                error: "Invalid entry metadata."
            });
        }

        // Validate the field entry.
        const entryError = validateEntry(entry);

        if (entryError) {
            return res.status(400).json({
                error: entryError
            });
        }

        // Verify staff ownership.
        if (entry.recorded_by !== req.staff.staff_id) {
            return res.status(403).json({
                error: "This entry belongs to another staff member."
            });
        }

        const files = req.files || [];

        // Validate photos.
        const photoError = validatePhotos(entry.photos, files);

        if (photoError) {
            return res.status(400).json({
                error: photoError
            });
        }

        // Stories may be submitted without photos.
        if (
            entry.photos.length === 0 &&
            entry.entry_type !== "story"
        ) {
            return res.status(400).json({
                error: "At least one photo is required."
            });
        }

        // Validate consent records.
        const consentError = validateConsentRecords(
            entry.consent_records,
            entry.photos
        );

        if (consentError) {
            return res.status(400).json({
                error: consentError
            });
        }

        // Validate story information and primary consent.
        const storyError = validateStory(entry);

        if (storyError) {
            return res.status(400).json({
                error: storyError
            });
        }

        try {
            // One transaction for the entry, photos, consent records and story.
            const result = await db.transaction(async trx => {

                // Insert the field entry first.
                const data = buildEntryData(
                    entry,
                    req.staff.staff_id
                );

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

            // Verify whether this is a retry of an existing submission.
            if (!created) {

                const existing = await trx("srca.field_entry")
                    .where({ client_uuid: entry.client_uuid })
                    .forUpdate()
                    .first();

                // Prevent access to another staff member's entry.
                if (
                    !existing ||
                    existing.recorded_by !== req.staff.staff_id
                ) {
                    return {
                        status: 409,
                        error: "Entry UUID conflict."
                    };
                }

                const identicalEntry = entriesMatch(existing, data);

                const identicalAttachments = identicalEntry &&
                    await attachmentsMatch(
                        trx,
                        existing.entry_id,
                        entry,
                        files
                    );

                    const identicalStory = identicalEntry &&
                        await storyMatches(
                            trx,
                            existing.entry_id,
                            entry
                        );

                    // Confirm an identical retry without inserting duplicates.
                    if (
                        identicalEntry &&
                        identicalAttachments &&
                        identicalStory
                    ) {

                    const savedPhotos = await trx("srca.photo")
                        .where({ entry_id: existing.entry_id })
                        .select(
                            "photo_id",
                            "client_uuid",
                            "storage_key"
                        );

                    return {
                        status: 200,
                        entry: {
                            entry_id: existing.entry_id,
                            client_uuid: existing.client_uuid,
                            version: existing.version,
                            review_status: existing.review_status
                        },
                        photos: savedPhotos
                    };
                }

            // Preserve conflicting photos without overwriting originals.
            const conflictPhotos = [];

            for (let i = 0; i < entry.photos.length; i++) {

                const stored = await saveConflictPhoto(files[i].buffer);

                conflictPhotos.push({
                    ...entry.photos[i],
                    storage_key: stored.storage_key,
                    size_bytes: stored.size_bytes
                });
            }

            // Preserve the complete incoming version.
            const conflictId = await recordEntryConflict(
                trx,
                existing,
                {
                    ...data,
                    version: entry.version ?? 1,
                    photos: conflictPhotos,
                    consent_records: entry.consent_records,
                    story_title: entry.story_title ?? null,
                    story_body: entry.story_body ?? null,
                    story_consent_uuid: entry.story_consent_uuid ?? null
                },
                req.staff.staff_id
            );

            return {
                status: 409,
                conflict_id: conflictId,
                error: "Entry conflict: both versions have been preserved."
            };
            }

                // Store the compressed photo files.
                const storedPhotos = [];

                for (let i = 0; i < entry.photos.length; i++) {
                    const stored = await savePhoto(
                        entry.photos[i].client_uuid,
                        files[i].buffer
                    );

                    storedPhotos.push(stored);
                }

                // Insert photo metadata and consent relationships.
                const savedPhotos = await insertPhotoRecords(
                    trx,
                    created.entry_id,
                    entry,
                    storedPhotos,
                    req.staff.staff_id
                );

                return {
                    status: 201,
                    entry: created,
                    photos: savedPhotos
                };
            });

            if (result.error) {
                return res.status(result.status).json({
                    error: result.error,
                    conflict_id: result.conflict_id ?? null
                });
            }

            return res.status(result.status).json({
                success: true,
                entry: result.entry,
                photos: result.photos
            });

        } catch (error) {
            console.error(
                "Photo synchronization failed:",
                error.code || error.message
            );

            return res.status(500).json({
                error: "Unable to synchronize entry and photos."
            });
        }
    });
});

// Determine whether an incoming entry matches a saved entry.
// Numbers are compared at their stored precision (for example revenue to two
// decimals), so 12.5 and 12.50 count as the same value.
function entriesMatch(existing, data) {

    const sameNumber = (a, b, decimals = 0) => {
        if (a == null || b == null) {
            return a == null && b == null;
        }

        return Number(a).toFixed(decimals) ===
               Number(b).toFixed(decimals);
    };

    return (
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
            new Date(data.recorded_at).getTime()
    );
}

// Compare submitted photos and consent against saved records.
async function attachmentsMatch(trx, entryId, entry, files) {

    const existingPhotos = await trx("srca.photo")
        .where({ entry_id: entryId });

    if (existingPhotos.length !== entry.photos.length) {
        return false;
    }

    for (let i = 0; i < entry.photos.length; i++) {

        const photo = entry.photos[i];

        const existing = existingPhotos.find(
            p => p.client_uuid === photo.client_uuid.toLowerCase()
        );

        if (!existing) {
            return false;
        }

        // Compare photo metadata.
        if (
            existing.caption !== (photo.caption || null) ||
            existing.shows_people !== photo.shows_people ||
            existing.shows_children !== photo.shows_children ||
            existing.width_px !== photo.width_px ||
            existing.size_bytes !== photo.size_bytes ||
            existing.alt_text !== photo.alt_text.trim()
        ) {
            return false;
        }

        // Compare actual image contents.
        if (
            !(await photoMatches(
                photo.client_uuid,
                files[i].buffer
            ))
        ) {
            return false;
        }

        // Retrieve the saved consent records.
        const existingConsents = await trx("srca.photo_consent as pc")
            .join(
                "srca.consent as c",
                "pc.consent_id",
                "c.consent_id"
            )
            .where("pc.photo_id", existing.photo_id)
            .select("c.*");

        const incomingConsents = entry.consent_records.filter(
            consent => photo.consent_uuids.some(
                uuid => uuid.toLowerCase() ===
                    consent.client_uuid.toLowerCase()
            )
        );

        if (existingConsents.length !== incomingConsents.length) {
            return false;
        }

        // Match each consent record only once.
        const unmatched = [...existingConsents];

        for (const consent of incomingConsents) {

            const index = unmatched.findIndex(saved =>
                saved.person_name === consent.person_name.trim() &&
                saved.is_minor === consent.is_minor &&
                saved.guardian_name ===
                    (consent.guardian_name?.trim() || null) &&
                new Date(saved.given_at).getTime() ===
                    new Date(consent.given_at).getTime()
            );

            if (index === -1) {
                return false;
            }

            unmatched.splice(index, 1);
        }
    }

    return true;
}

// Validate story information and primary consent.
function validateStory(entry) {

    if (entry.entry_type !== "story") {
        return null;
    }

    if (
        typeof entry.story_title !== "string" ||
        !entry.story_title.trim() ||
        entry.story_title.length > 150
    ) {
        return "A valid story title is required.";
    }

    if (
        typeof entry.story_body !== "string" ||
        !entry.story_body.trim() ||
        entry.story_body.length > 10000
    ) {
        return "A valid story description is required.";
    }

    if (
        typeof entry.story_consent_uuid !== "string" ||
        !Array.isArray(entry.consent_records)
    ) {
        return "Story consent is required.";
    }

    const primaryConsent = entry.consent_records.find(
        consent =>
            consent.client_uuid.toLowerCase() ===
            entry.story_consent_uuid.toLowerCase()
    );

    if (!primaryConsent) {
        return "Primary story consent was not found.";
    }

    // Ensure additional consent records are associated with photos.
    for (const consent of entry.consent_records) {
        if (
            consent !== primaryConsent &&
            consent.photo_indexes.length === 0
        ) {
            return "Additional consent records must be linked to photos.";
        }
    }

    return null;
}

// Compare an incoming story against the saved story.
async function storyMatches(trx, entryId, entry) {

    if (entry.entry_type !== "story") {
        return true;
    }

    const existing = await trx("srca.story as s")
        .join(
            "srca.consent as c",
            "s.consent_id",
            "c.consent_id"
        )
        .where("s.entry_id", entryId)
        .select(
            "s.title",
            "s.body",
            "c.person_name",
            "c.is_minor",
            "c.guardian_name",
            "c.given_at"
        )
        .first();

    if (!existing) {
        return false;
    }

    const consent = entry.consent_records.find(
        record =>
            record.client_uuid.toLowerCase() ===
            entry.story_consent_uuid.toLowerCase()
    );

    if (!consent) {
        return false;
    }

    return (
        existing.title === entry.story_title.trim() &&
        existing.body === entry.story_body.trim() &&
        existing.person_name === consent.person_name.trim() &&
        existing.is_minor === consent.is_minor &&
        existing.guardian_name ===
            (consent.guardian_name?.trim() || null) &&
        new Date(existing.given_at).getTime() ===
            new Date(consent.given_at).getTime()
    );
}

// Preserve conflicting entry data without overwriting the original.
async function recordEntryConflict(
    trx,
    existing,
    incomingData,
    staffId
) {
    const baseVersion = Number(incomingData.version ?? 1);

    if (
        !Number.isInteger(baseVersion) ||
        baseVersion < 1 ||
        baseVersion > 2147483647
    ) {
        throw new Error("Invalid entry version.");
    }

    const serialized = JSON.stringify(incomingData);

    // Prevent identical conflict retries from creating duplicates.
    const previous = await trx("srca.entry_conflict")
        .where({
            entry_id: existing.entry_id,
            incoming_by: staffId,
            base_version: baseVersion,
            resolved: false
        })
        .whereRaw("incoming_data = ?::jsonb", [serialized])
        .first();

    if (previous) {
        return previous.conflict_id;
    }

    const [created] = await trx("srca.entry_conflict")
        .insert({
            entry_id: existing.entry_id,
            incoming_data: serialized,
            incoming_by: staffId,
            base_version: baseVersion,
            resolved: false
        })
        .returning("conflict_id");

    return created.conflict_id;
}

// Retrieve both versions of an entry for conflict review.
// A field officer opens a conflict to see the saved version and their own
// version side by side before choosing.
router.get("/conflicts/:id", async (req, res) => {

    const conflictId = Number(req.params.id);
    const staffId = req.staff.staff_id;

    if (
        !Number.isInteger(conflictId) ||
        conflictId < 1 ||
        conflictId > 2147483647
    ) {
        return res.status(400).json({
            error: "Invalid conflict ID."
        });
    }

    try {
        // Only allow staff to access their own conflicts.
        const conflict = await db("srca.entry_conflict")
            .where({
                conflict_id: conflictId,
                incoming_by: staffId
            })
            .first();

        if (!conflict) {
            return res.status(404).json({
                error: "Conflict not found."
            });
        }

        // Retrieve the original database entry.
        const existing = await db("srca.field_entry")
            .where({
                entry_id: conflict.entry_id,
                recorded_by: staffId
            })
            .first();

        if (!existing) {
            return res.status(404).json({
                error: "Original entry not found."
            });
        }

        // Retrieve original photo metadata.
        const photos = await db("srca.photo")
            .where({ entry_id: existing.entry_id })
            .select(
                "photo_id",
                "client_uuid",
                "caption",
                "alt_text",
                "shows_people",
                "shows_children",
                "size_bytes"
            );

        // Retrieve original photo consent information.
        for (const photo of photos) {
            photo.consent_records =
                await db("srca.photo_consent as pc")
                    .join(
                        "srca.consent as c",
                        "pc.consent_id",
                        "c.consent_id"
                    )
                    .where("pc.photo_id", photo.photo_id)
                    .select(
                        "c.person_name",
                        "c.is_minor",
                        "c.guardian_name",
                        "c.given_at",
                        "c.withdrawn_at"
                    );
        }

        // Retrieve original story information, if applicable.
        const story = await db("srca.story as s")
            .join(
                "srca.consent as c",
                "s.consent_id",
                "c.consent_id"
            )
            .where("s.entry_id", existing.entry_id)
            .select(
                "s.title",
                "s.body",
                "s.status",
                "c.person_name",
                "c.is_minor",
                "c.guardian_name",
                "c.given_at",
                "c.withdrawn_at"
            )
            .first();

        return res.json({
            success: true,
            conflict_id: conflict.conflict_id,
            resolved: conflict.resolved,
            base_version: conflict.base_version,
            created_at: conflict.created_at,

            existing: {
                ...existing,
                photos,
                story: story || null
            },

            incoming: conflict.incoming_data
        });

    } catch (error) {
        console.error("Conflict retrieval failed:", error.code);

        return res.status(500).json({
            error: "Unable to retrieve conflict."
        });
    }
});

// Resolve a conflict by retaining the existing server version.
// The field officer chooses which version to keep. Either way both versions
// stay in entry_conflict, so nothing is lost silently (brief requirement).
router.post("/conflicts/:id/resolve", async (req, res) => {

    const conflictId = Number(req.params.id);
    const staffId = req.staff.staff_id;
    const { choice } = req.body || {};

    if (
        !Number.isInteger(conflictId) ||
        conflictId < 1 ||
        conflictId > 2147483647
    ) {
        return res.status(400).json({
            error: "Invalid conflict ID."
        });
    }

    if (!["keep_existing", "use_incoming"].includes(choice)) {
        return res.status(400).json({
            error: "Invalid or unsupported resolution choice."
        });
    }

    try {
        const result = await db.transaction(async trx => {

            const conflict = await trx("srca.entry_conflict")
                .where({
                    conflict_id: conflictId,
                    incoming_by: staffId
                })
                .first()
                .forUpdate();

            if (!conflict) {
                return {
                    status: 404,
                    error: "Conflict not found."
                };
            }

            let existing = await trx("srca.field_entry")
                .where({
                    entry_id: conflict.entry_id,
                    recorded_by: staffId
                })
                .first()
                .forUpdate();

            if (!existing) {
                return {
                    status: 404,
                    error: "Original entry not found."
                };
            }

            // Accept incoming changes for entries without attachments.
if (!conflict.resolved && choice === "use_incoming") {

    const incoming = conflict.incoming_data;

    const originalPhoto = await trx("srca.photo")
        .where({ entry_id: existing.entry_id })
        .first();

    const originalStory = await trx("srca.story")
        .where({ entry_id: existing.entry_id })
        .first();

    if (
        originalPhoto ||
        originalStory ||
        existing.entry_type === "story" ||
        incoming.entry_type === "story" ||
        incoming.photos?.length ||
        incoming.consent_records?.length
    ) {
        return {
            status: 400,
            error: "Attachment conflicts require additional review. Both versions remain preserved."
        };
    }

    // Prevent outdated versions from overwriting newer changes.
    if (existing.version !== conflict.base_version) {
        return {
            status: 409,
            error: "The server version has changed. Incoming changes cannot be safely applied."
        };
    }

    const validationError = validateEntry(incoming);

    if (validationError) {
        return {
            status: 400,
            error: validationError
        };
    }

    // Preserve the previous server version for reference.
    await trx("srca.entry_conflict")
        .where({ conflict_id: conflictId })
        .update({
            incoming_data: JSON.stringify({
                ...incoming,
                previous_server_version: existing,
                resolution_choice: "use_incoming"
            })
        });

    // Prepare the validated incoming fields.
    const updatedData = buildEntryData(incoming, staffId);

    delete updatedData.client_uuid;
    delete updatedData.recorded_by;

    updatedData.version = existing.version + 1;
    updatedData.review_status = "pending";
    updatedData.reviewed_by = null;
    updatedData.reviewed_at = null;
    updatedData.review_comment = null;
    updatedData.synced_at = new Date();

    const [updated] = await trx("srca.field_entry")
        .where({ entry_id: existing.entry_id })
        .update(updatedData)
        .returning("*");

    existing = updated;
}

            // Preserve both versions and mark the conflict resolved.
            if (!conflict.resolved) {
                await trx("srca.entry_conflict")
                    .where({ conflict_id: conflictId })
                    .update({
                        resolved: true,
                        resolved_by: staffId
                    });
            }

            return {
                status: 200,
                success: true,
                conflict_id: conflictId,
                resolved: true,
                entry: existing
            };
        });

        return res.status(result.status).json(result);

    } catch (error) {
        console.error("Conflict resolution failed:", error.code);

        return res.status(500).json({
            error: "Unable to resolve conflict."
        });
    }
});

// Exposed for tests (OKR KR1 helpers)
// (Tests call these directly to check the OKR timing and outcome rules.)
router.formStartedAt = formStartedAt;
router.syncOutcome = syncOutcome;

// Export the router for index.js.
module.exports = router;
