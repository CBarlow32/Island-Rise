const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const sharp = require("sharp");

const {
    S3Client,
    PutObjectCommand,
    GetObjectCommand,
    DeleteObjectCommand
} = require("@aws-sdk/client-s3");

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

const MAX_PHOTO_SIZE = 300000;
// Retrieve a private object from S3.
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
async function saveS3Photo(key, buffer) {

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

async function staffPhotoSource(storageKey) {
    const upload = storageKey.startsWith("field-photos/");
    let file;
    if (upload) {
        if (!/^field-photos\/[a-f0-9-]{36}\.webp$/.test(storageKey)) return null;
        file = photoPath(storageKey);
    } else if (/^photos\/full\/photo-\d{2}\.webp$/.test(storageKey)) {
        const directory = process.env.PHOTO_LIBRARY_DIR || path.join(__dirname, "..", "storage", "photos", "full");
        file = path.resolve(directory, path.basename(storageKey));
    }
    if (file) {
        try {
            if ((await fs.stat(file)).isFile()) return { file };
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
    const base = (process.env.MEDIA_BASE_URL || "").replace(/\/+$/, "");
    if (!upload && base) return { url: base + "/" + storageKey.split("/").map(encodeURIComponent).join("/") };
    return null;
}

async function staffPreviewPath(photo) {
    return await staffPhotoSource(photo.storage_key) ? `/admin/photos/${photo.photo_id}/image` : null;
}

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

function photoPath(storageKey) {
    if (!/^field-photos\/[a-f0-9-]{36}\.webp$/.test(storageKey)) throw Object.assign(new Error("Photo file not found."), { status: 404 });
    return path.join(STORAGE_ROOT, path.basename(storageKey));
}
async function readPhoto(storageKey) {
    const filePath = photoPath(storageKey);

    if (s3) {
        return readS3Photo(storageKey);
    }

    return fs.readFile(filePath);
}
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