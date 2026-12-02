const express = require("express");
const crypto = require("crypto");
const media = require("../services/media-management");
const storage = require("../services/photo-storage");
const { loadItem, validate, addVersion, fail } = require("../services/site-content");

module.exports = function mediaRouter({ db, writable, audit }) {
    const router = express.Router();
    const validId = value => /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;

    async function creationForm(req, res, kind, error) {
        const fields = await media.fields(db, kind);
        if (kind === "stories") fields.unshift({ key: "title", label: "Story title", max: 150, required: true }, { key: "body", label: "Story text", max: 30000, multiline: true, required: true });
        res.status(error?.status || 200).render("admin/media-new", { title: kind === "photos" ? "Upload a photo" : "Create a story", kind, fields,
            editing: { people_count: "", children_count: "", ...req.body }, error: error?.message });
    }
    for (const kind of ["stories", "photos"]) {
        router.get("/" + kind + "/new", writable, (req, res) => creationForm(req, res, kind));
        router.post("/" + kind + "/new", writable, async (req, res) => {
            let savedFile;
            try {
                const content = media.validate(kind, req.body);
                let prepared;
                if (kind === "photos") {
                    if (!req.file) throw fail(400, "Choose a JPG, PNG, or WebP photo to upload.");
                    prepared = await storage.preparePhoto(req.file.buffer);
                    savedFile = await storage.savePhoto(crypto.randomUUID(), prepared.buffer);
                }
                const id = await db.transaction(async trx => {
                    let id;
                    if (kind === "stories") {
                        const entry = await trx("srca.field_entry").where({ entry_id: content.entry_id }).first("entry_id");
                        const consent = await trx("srca.consent").where({ consent_id: content.consent_id }).first("consent_id");
                        if (!entry || !consent) throw fail(400, "Choose an existing field report and consent record.");
                        const [row] = await trx("srca.story").insert({ ...content, status: "draft" }).returning("story_id");
                        id = row.story_id;
                    } else {
                        const [row] = await trx("srca.photo").insert({ ...savedFile, caption: content.caption, alt_text: content.alt_text,
                            width_px: prepared.width, original_file: String(req.file.originalname).replaceAll("\\", "/").split("/").pop().slice(0, 150),
                            shows_people: content.people_count > 0, shows_children: content.children_count > 0,
                            people_count: content.people_count, children_count: content.children_count, is_published: false }).returning("photo_id");
                        id = row.photo_id;
                    }
                    const item = await loadItem(trx, kind, String(id), true);
                    await addVersion(trx, item, req.staff, validate(item, content), "draft");
                    await audit(trx, req.staff, "create", kind === "photos" ? "photo" : "story", id);
                    return id;
                });
                savedFile = null;
                res.redirect(303, `/admin/site/${kind}/${id}?action=saved`);
            } catch (error) {
                if (savedFile) await storage.removePhoto(savedFile.storage_key);
                if (error.status === 400) return creationForm(req, res, kind, error);
                throw error;
            }
        });
    }

    router.get("/photos/:id/image", async (req, res) => {
        if (!validId(req.params.id)) return res.sendStatus(404);
        const photo = await db("srca.photo").where({ photo_id: req.params.id }).first("storage_key");
        if (!photo) return res.sendStatus(404);
        if (!photo.storage_key.startsWith("field-photos/")) {
            const base = (process.env.MEDIA_BASE_URL || "").replace(/\/+$/, "");
            if (!base) return res.sendStatus(404);
            return res.redirect(base + "/" + photo.storage_key.split("/").map(encodeURIComponent).join("/"));
        }
        try { res.type("webp").send(await storage.readPhoto(photo.storage_key)); }
        catch (error) { if (error.code === "ENOENT") return res.sendStatus(404); throw error; }
    });

    router.get("/consents/new", writable, (req, res) => res.render("admin/consent-new", { title: "Record consent", editing: {}, error: null }));
    router.post("/consents/new", writable, async (req, res) => {
        try {
            const field = (key, max, required = false) => {
                const value = req.body[key] ?? "";
                if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) throw fail(400, "Complete the consent details within the displayed limits.");
                return value.trim();
            };
            const person_name = field("person_name", 100, true), guardian_name = field("guardian_name", 100);
            const is_minor = req.body.is_minor === "yes";
            if (is_minor && !guardian_name) throw fail(400, "Record the guardian’s name for a child.");
            const given = field("given_at", 10, true);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(given) || !Number.isFinite(Date.parse(given)) || new Date(given).toISOString().slice(0, 10) !== given || Date.parse(given) > Date.now()) throw fail(400, "Enter a valid consent date on or before today.");
            const consent_method = field("consent_method", 30, true);
            if (!["written", "verbal", "digital"].includes(consent_method)) throw fail(400, "Choose how consent was given.");
            const data = { person_name, guardian_name: guardian_name || null, is_minor, given_at: given,
                consent_method, consent_reference: field("consent_reference", 255) || null, consent_note: field("consent_note", 3000) || null, recorded_by: req.staff.staff_id };
            const id = await db.transaction(async trx => {
                const [row] = await trx("srca.consent").insert(data).returning("consent_id");
                await audit(trx, req.staff, "create", "consent", row.consent_id);
                return row.consent_id;
            });
            res.redirect(303, "/admin/consents/" + id);
        } catch (error) {
            if (error.status === 400) return res.status(400).render("admin/consent-new", { title: "Record consent", editing: req.body, error: error.message });
            throw error;
        }
    });
    router.get("/consents/options", async (req, res) => res.json(await media.listConsents(db)));
    router.get("/consents/:id", async (req, res) => {
        if (!validId(req.params.id)) return res.sendStatus(404);
        const consent = await db("srca.consent as c").join("srca.staff_user as s", "s.staff_id", "c.recorded_by")
            .where("c.consent_id", req.params.id).first("c.*", "s.first_name", "s.last_name");
        if (!consent) return res.sendStatus(404);
        const [stories, photos] = await Promise.all([
            db("srca.story").where({ consent_id: consent.consent_id }).select("story_id", "title", "withdrawn_at"),
            db("srca.photo as p").join("srca.photo_consent as pc", "pc.photo_id", "p.photo_id").where("pc.consent_id", consent.consent_id).select("p.photo_id", "p.caption", "p.alt_text", "p.withdrawn_at")
        ]);
        res.render("admin/consent", { title: "Consent record", consent, stories, photos });
    });
    return router;
};
