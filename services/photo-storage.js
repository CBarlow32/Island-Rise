// =====================================================================
// services/photo-storage.js: where photo files are kept.
// Photos are PRIVATE: they are never served straight from storage. The app
// checks consent first (routes/public.js and routes/admin.js), then reads
// the file. On AWS the files live in a private S3 bucket (PHOTO_BUCKET);
// locally they go to the storage/ folder. Every photo is a WebP image of at
// most 300 KB, small enough for slow connections in the Solomon Islands.
// =====================================================================
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
// sharp resizes and compresses images on the server.
const sharp = require("sharp");

const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand
} = require("@aws-sdk/client-s3");

// On AWS, PHOTO_BUCKET names the S3 bucket. Without it, photos are saved on
// the local disk (development only: a Beanstalk server's disk is temporary).
const PHOTO_BUCKET = process.env.PHOTO_BUCKET || "";

const s3 = PHOTO_BUCKET
    ? new S3Client({
        region: process.env.AWS_REGION || "us-east-2"
    })
    : null;

// Private local storage for development.
const STORAGE_ROOT = process.env.PHOTO_STORAGE_DIR ? path.resolve(process.env.PHOTO_STORAGE_DIR) : path.join(
    __dirname,
    "..",
    "storage",
    "field-photos"
);

// 300 KB per photo (brief: images are compressed and resized automatically).
const MAX_PHOTO_SIZE = 300000;
// Retrieve a private object from S3.
// Not-found errors are turned into ENOENT, the same error a missing local
// file gives, so the rest of the code handles both storage types the same way.
async function readS3Photo(key) {
    try {
        const result = await s3.send(
            new GetObjectCommand({
                Bucket: PHOTO_BUCKET,
                Key: key
            })
        );

        return Buffer.from(
            await result.Body.transformToByteArray()
        );

    } catch (error) {
        if (
            error.name === "NoSuchKey" ||
            error.$metadata?.httpStatusCode === 404
        ) {
            error.code = "ENOENT";
        }

        throw error;
    }
}

// Upload without overwriting an existing object.
// IfNoneMatch "*" makes S3 refuse to overwrite an existing photo. If the same
// photo is uploaded again (a sync retry), we check the bytes are identical.
async function saveS3Photo(key, buffer) {

    // Try up to 3 times when S3 reports a temporary conflict (409).
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            await s3.send(
                new PutObjectCommand({
                    Bucket: PHOTO_BUCKET,
                    Key: key,
                    Body: buffer,
                    ContentType: "image/webp",
                    ServerSideEncryption: "AES256",
                    IfNoneMatch: "*"
                })
            );

            return {
                storage_key: key,
                size_bytes: buffer.length
            };

        } catch (error) {

            const status = error.$metadata?.httpStatusCode;

            if (status === 409 && attempt < 2) {
                continue;
            }

            if (status !== 412) {
                throw error;
            }

            const existing = await readS3Photo(key);

            if (!existing.equals(buffer)) {
                throw new Error("Photo storage conflict.");
            }

            return {
                storage_key: key,
                size_bytes: buffer.length
            };
        }
    }
}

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
    if (s3) {
        return saveS3Photo(`field-photos/${fileName}`, buffer);
    }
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
            const existing = s3
                ? await readS3Photo(`field-photos/${photoUuid.toLowerCase()}.webp`)
                : await fs.readFile(filePath);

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
        STORAGE_ROOT,
        `${photoUuid.toLowerCase()}.webp`
    );

    try {
        const existing = await readPhoto(
            `field-photos/${photoUuid.toLowerCase()}.webp`
        );

        return existing.equals(buffer);
    } catch (error) {
        if (error.code === "ENOENT") {
            return false;
        }

        throw error;
    }
}

// A conflicting version of a photo is named by a hash of its contents, so
// saving the same file twice stores it only once.
// Store conflicting photos separately from original photos.
async function saveConflictPhoto(buffer) {

    validatePhotoBuffer(buffer);

    const { createHash } = require("crypto");

    const hash = createHash("sha256")
        .update(buffer)
        .digest("hex");

    if (s3) {
        return saveS3Photo(`conflict-photos/${hash}.webp`, buffer);
    }

    const directory = path.join(
        path.dirname(STORAGE_ROOT),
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

// Functions used by the field sync API, the photo forms and the public site.
module.exports = {
    savePhoto,
    validatePhotoBuffer,
    photoMatches,
    saveConflictPhoto,
    preparePhoto,
    readPhoto,
    removePhoto,
    staffPhotoSource,
    staffPreviewPath
};

// Locate a private photo for authenticated staff previews.
async function staffPhotoSource(storageKey) {
    if (typeof storageKey !== "string") return null;

    const upload = /^field-photos\/[a-f0-9-]{36}\.webp$/.test(storageKey);
    const library = /^photos\/full\/photo-\d{2}\.webp$/.test(storageKey);

    if (!upload && !library) return null;

    if (s3) {
        return { s3Key: storageKey };
    }

    const directory = process.env.PHOTO_LIBRARY_DIR ||
        path.join(__dirname, "..", "storage", "photos", "full");

    const file = upload
        ? photoPath(storageKey)
        : path.resolve(directory, path.basename(storageKey));

    try {
        if ((await fs.stat(file)).isFile()) {
            return { file };
        }
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }

    return null;
}

// The admin preview address for a photo, or null if its file isn't available.
async function staffPreviewPath(photo) {
    return await staffPhotoSource(photo.storage_key) ? `/admin/photos/${photo.photo_id}/image` : null;
}

// Prepares a staff upload: accepts JPG, PNG or WebP, turns it upright, fits it
// inside 800 x 800 pixels and saves it as WebP, lowering the quality step by
// step until it is under 300 KB. Very large or odd files are refused.
async function preparePhoto(buffer) {
    try {
        const image = sharp(buffer, { limitInputPixels: 40000000, failOn: "warning" });
        const metadata = await image.metadata();
        if (!["jpeg", "png", "webp"].includes(metadata.format) || (metadata.pages || 1) > 1) throw new Error("Unsupported image");
        for (const quality of [78, 60, 40]) {
            const { data, info } = await image.clone().rotate().resize({ width: 800, height: 800, fit: "inside", withoutEnlargement: true })
                .webp({ quality }).toBuffer({ resolveWithObject: true });
            if (data.length <= MAX_PHOTO_SIZE) return { buffer: data, width: info.width };
        }
        throw new Error("Image too large");
    } catch (_) {
        throw Object.assign(new Error("Choose a valid JPG, PNG, or WebP photo up to 10 MB and 40 megapixels."), { status: 400 });
    }
}

// Builds the local file path from a storage key, only for well-formed keys,
// so a crafted key can't reach other files on the server.
function photoPath(storageKey) {
    if (!/^field-photos\/[a-f0-9-]{36}\.webp$/.test(storageKey)) throw Object.assign(new Error("Photo file not found."), { status: 404 });
    return path.join(STORAGE_ROOT, path.basename(storageKey));
}
// Read a private photo from S3 or local storage.
async function readPhoto(storageKey) {
    if (typeof storageKey !== "string") {
        throw Object.assign(new Error("Photo not found."), {
            code: "ENOENT"
        });
    }

    const upload = /^field-photos\/[a-f0-9-]{36}\.webp$/.test(storageKey);
    const library = /^photos\/full\/photo-\d{2}\.webp$/.test(storageKey);

    if (!upload && !library) {
        throw Object.assign(new Error("Photo not found."), {
            code: "ENOENT"
        });
    }

    if (s3) {
        return readS3Photo(storageKey);
    }

    if (library) {
        const directory = process.env.PHOTO_LIBRARY_DIR ||
            path.join(__dirname, "..", "storage", "photos", "full");

        return fs.readFile(
            path.resolve(directory, path.basename(storageKey))
        );
    }

    return fs.readFile(photoPath(storageKey));
}
// Deletes a stored field photo (used when saving its database row failed).
async function removePhoto(storageKey) {
    const filePath = photoPath(storageKey);

    if (s3) {
        await s3.send(
            new DeleteObjectCommand({
                Bucket: PHOTO_BUCKET,
                Key: storageKey
            })
        );

        return;
    }

    await fs.rm(filePath, { force: true });
}