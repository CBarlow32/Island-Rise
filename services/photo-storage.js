const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

// Private local storage for development.
const STORAGE_ROOT = path.join(
    __dirname,
    "..",
    "storage",
    "field-photos"
);

const MAX_PHOTO_SIZE = 300000;

// Validate the compressed photo.
function validatePhotoBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        throw new Error("Photo file is empty or invalid.");
    }

    if (buffer.length > MAX_PHOTO_SIZE) {
        throw new Error("Photo exceeds the 300 KB limit.");
    }

    // Check the WebP file signature.
    if (
        buffer.length < 12 ||
        buffer.toString("ascii", 0, 4) !== "RIFF" ||
        buffer.toString("ascii", 8, 12) !== "WEBP"
    ) {
        throw new Error("Only WebP photos are supported.");
    }
}

// Save a photo to private storage.
async function savePhoto(photoUuid, buffer) {
    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidPattern.test(photoUuid)) {
        throw new Error("Invalid photo UUID.");
    }

    validatePhotoBuffer(buffer);

    const fileName = `${photoUuid.toLowerCase()}.webp`;
    const filePath = path.join(STORAGE_ROOT, fileName);

    await fs.mkdir(STORAGE_ROOT, { recursive: true });

    // Write to a temporary file before publishing the complete file.
    const temporaryPath = `${filePath}.${crypto.randomUUID()}.tmp`;

    try {
        await fs.writeFile(temporaryPath, buffer, { flag: "wx" });

        try {
            // Create the final file without overwriting existing photos.
            await fs.link(temporaryPath, filePath);

        } catch (error) {
            if (error.code !== "EEXIST") {
                throw error;
            }

            // A retry is allowed only if the file is identical.
            const existing = await fs.readFile(filePath);

            if (!existing.equals(buffer)) {
                throw new Error("Photo UUID conflict.");
            }
        }

    } finally {
        await fs.rm(temporaryPath, { force: true });
    }

    return {
        storage_key: `field-photos/${fileName}`,
        size_bytes: buffer.length
    };
}

// Compare an uploaded photo against an existing stored photo.
async function photoMatches(photoUuid, buffer) {
    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (
        typeof photoUuid !== "string" ||
        !uuidPattern.test(photoUuid) ||
        !Buffer.isBuffer(buffer)
    ) {
        return false;
    }

    const filePath = path.join(
        process.cwd(),
        "storage",
        "field-photos",
        `${photoUuid.toLowerCase()}.webp`
    );

    try {
        const existing = await fs.readFile(filePath);

        return existing.equals(buffer);
    } catch (error) {
        if (error.code === "ENOENT") {
            return false;
        }

        throw error;
    }
}

// Store conflicting photos separately from original photos.
async function saveConflictPhoto(buffer) {

    validatePhotoBuffer(buffer);

    const { createHash } = require("crypto");

    const hash = createHash("sha256")
        .update(buffer)
        .digest("hex");

    const directory = path.join(
        process.cwd(),
        "storage",
        "conflict-photos"
    );

    await fs.mkdir(directory, { recursive: true });

    const filename = `${hash}.webp`;
    const filePath = path.join(directory, filename);

    try {
        await fs.writeFile(filePath, buffer, {
            flag: "wx"
        });
    } catch (error) {
        if (error.code !== "EEXIST") {
            throw error;
        }

        const existing = await fs.readFile(filePath);

        if (!existing.equals(buffer)) {
            throw new Error("Conflict photo storage mismatch.");
        }
    }

    return {
        storage_key: `conflict-photos/${filename}`,
        size_bytes: buffer.length
    };
}

module.exports = {
    savePhoto,
    validatePhotoBuffer,
    photoMatches,
    saveConflictPhoto
};