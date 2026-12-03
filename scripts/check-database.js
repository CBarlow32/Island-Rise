// Usage: node scripts/check-database.js   (prints a JSON report, changes nothing)
// Checks lookup values, guardian consent, staff MFA, constraints, indexes and
// auto-number sequences, then tests admin_migration.sql and rolls it back.
// Read-only data-integrity checks and a rollback-only migration rehearsal.
const fs = require("fs");
const path = require("path");
const db = require("../db");

// Everything runs in one transaction that is always rolled back at the end.
async function main() {
    const result = {};
    await db.transaction(async trx => {
        await trx.raw("SET LOCAL statement_timeout = '30s'");
        result.roles = (await trx("srca.role").select("role_name").orderBy("role_name")).map(row => row.role_name);
        result.crm_statuses = (await trx("srca.crm_status").select("status_name").orderBy("sort_order")).map(row => row.status_name);
        result.pillars = (await trx("srca.pillar").select("slug").orderBy("slug")).map(row => row.slug);
        result.inquiry_types = (await trx("srca.inquiry_type").select("type_name").orderBy("type_name")).map(row => row.type_name);
        result.minor_consents_without_guardian = Number((await trx("srca.consent").where("is_minor", true).whereRaw("NULLIF(trim(guardian_name), '') IS NULL").count("* as n").first()).n);
        const staff = await trx("srca.staff_user").count("* as total").count({ mfa_secrets: "mfa_secret" }).first();
        result.staff_count = Number(staff.total);
        result.staff_with_mfa_secret = Number(staff.mfa_secrets);
        const logins = await trx.raw("SELECT count(*) FILTER (WHERE is_active AND mfa_enabled AND mfa_secret IS NOT NULL) AS configured FROM srca.staff_user");
        result.active_staff_with_mfa_enabled_and_secret = Number(logins.rows[0].configured);
        const constraints = await trx.raw("SELECT count(*) AS n FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='srca' AND NOT c.convalidated");
        const indexes = await trx.raw("SELECT count(*) AS n FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='srca' AND (NOT i.indisvalid OR NOT i.indisready)");
        result.unvalidated_constraints = Number(constraints.rows[0].n);
        result.invalid_indexes = Number(indexes.rows[0].n);
        const extras = await trx.raw(`SELECT
          (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='srca' AND NOT t.tgisinternal) AS user_triggers,
          (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='srca') AS routines,
          (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='srca') AS row_policies`);
        result.additional_catalog_objects = extras.rows[0];
        // Find auto-number sequences that are behind the highest id in their table
        // (they would fail on the next insert).
        const seqs = await trx("information_schema.columns").where({ table_schema: "srca" }).where("column_default", "like", "nextval(%").select("table_name", "column_name");
        result.sequences_at_risk = [];
        for (const col of seqs) {
            const seq = (await trx.raw("SELECT pg_get_serial_sequence(?, ?) AS name", [`srca.${col.table_name}`, col.column_name])).rows[0].name;
            if (!seq) continue;
            const state = (await trx.raw("SELECT last_value, is_called FROM ??", [seq])).rows[0];
            const max = (await trx("srca." + col.table_name).max({ value: col.column_name }).first()).value;
            const next = BigInt(state.last_value) + (state.is_called ? 1n : 0n);
            if (max !== null && next <= BigInt(max)) result.sequences_at_risk.push(`${col.table_name}.${col.column_name}`);
        }
        // Rehearse the admin migration and check it wouldn't change the photo view.
        const before = (await trx.raw("SELECT pg_get_viewdef('srca.v_public_photos'::regclass, true) AS definition")).rows[0].definition;
        await trx.raw(fs.readFileSync(path.join(__dirname, "migrations/admin_migration.sql"), "utf8"));
        const after = (await trx.raw("SELECT pg_get_viewdef('srca.v_public_photos'::regclass, true) AS definition")).rows[0].definition;
        result.admin_migration_view_unchanged = before === after;
        await trx.rollback();
    });
    console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error("Database check failed:", error.message); process.exitCode = 1; }).finally(() => db.destroy());
