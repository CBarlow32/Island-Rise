// Usage: node scripts/compare-schema.js   (prints the differences as JSON)
// Compare the checked-in DDL with srca without rebuilding or seeding it.
// The reference schema is created inside a transaction that is always rolled back.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const db = require("../db");

// Collects a schema's tables, columns, constraints, indexes and views.
async function snapshot(trx, schema) {
    const columns = await trx("information_schema.columns")
        .where({ table_schema: schema }).select("table_name", "column_name", "data_type", "udt_name", "character_maximum_length", "numeric_precision", "numeric_scale", "is_nullable", "column_default", "is_identity")
        .orderBy(["table_name", "ordinal_position"]);
    const objects = await trx("information_schema.tables").where({ table_schema: schema }).select("table_name", "table_type").orderBy("table_name");
    const constraints = (await trx.raw(`
        SELECT c.relname AS table_name, k.contype AS type, pg_get_constraintdef(k.oid, true) AS definition
        FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=? ORDER BY c.relname, k.contype, definition`, [schema])).rows;
    const indexes = (await trx.raw(`
        SELECT t.relname AS table_name, pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        WHERE n.nspname=? AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid=i.indexrelid)
        ORDER BY t.relname, definition`, [schema])).rows;
    const views = (await trx.raw(`
        SELECT c.relname AS name, pg_get_viewdef(c.oid, true) AS definition
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=? AND c.relkind='v' ORDER BY c.relname`, [schema])).rows;
    return { objects, columns, constraints, indexes, views };
}
// Removes the schema name and extra spaces so two schemas can be compared.
function normalize(value, schema) {
    return JSON.stringify(value).split(schema + ".").join("SCHEMA.").replace(/\s+/g, " ");
}
// Lists what is missing, extra or different in the live schema compared with
// the checked-in one.
function comparison(expected, actual, schema) {
    const by = (rows, key) => new Map(rows.map(row => [key(row), row]));
    const columnKey = r => `${r.table_name}.${r.column_name}`;
    const expectedCols = by(expected.columns, columnKey), actualCols = by(actual.columns, columnKey);
    const expectedObjects = by(expected.objects, r => r.table_name), actualObjects = by(actual.objects, r => r.table_name);
    const normalizeColumn = (r, sourceSchema) => {
        const row = { ...r };
        if (row.column_default) row.column_default = row.column_default.replaceAll(sourceSchema + ".", "SCHEMA.").replace(/nextval\('[^']*\.([^.]*)'::regclass\)/, "nextval('$1'::regclass)");
        return row;
    };
    const differences = {
        missing_objects: [...expectedObjects.keys()].filter(k => !actualObjects.has(k)),
        extra_objects: [...actualObjects.keys()].filter(k => !expectedObjects.has(k)),
        object_type_changes: [...expectedObjects.keys()].filter(k => actualObjects.has(k) && expectedObjects.get(k).table_type !== actualObjects.get(k).table_type),
        missing_columns: [...expectedCols.keys()].filter(k => !actualCols.has(k)),
        extra_columns: [...actualCols.keys()].filter(k => !expectedCols.has(k)),
        changed_columns: [...expectedCols.keys()].filter(k => actualCols.has(k) && JSON.stringify(normalizeColumn(expectedCols.get(k), schema)) !== JSON.stringify(normalizeColumn(actualCols.get(k), "srca"))).map(k => ({ column: k, expected: normalizeColumn(expectedCols.get(k), schema), actual: normalizeColumn(actualCols.get(k), "srca") }))
    };
    for (const kind of ["constraints", "indexes"]) {
        const wanted = by(expected[kind], r => normalize(r, schema));
        const found = by(actual[kind], r => normalize(r, "srca"));
        differences[`missing_${kind}`] = [...wanted.keys()].filter(k => !found.has(k)).map(k => wanted.get(k));
        differences[`extra_${kind}`] = [...found.keys()].filter(k => !wanted.has(k)).map(k => found.get(k));
    }
    const expectedViews = by(expected.views, r => r.name), actualViews = by(actual.views, r => r.name);
    differences.changed_views = [...expectedViews.keys()].filter(k => actualViews.has(k) && normalize(expectedViews.get(k).definition, schema) !== normalize(actualViews.get(k).definition, "srca"));
    return differences;
}
// Builds the checked-in tables in a temporary schema with a random name,
// compares, then rolls everything back.
async function main() {
    const schema = "srca_compare_" + crypto.randomBytes(6).toString("hex");
    const file = fs.readFileSync(path.join(__dirname, "../database/srca_schema.sql"), "utf8");
    const start = file.indexOf("CREATE TABLE role (");
    const end = file.indexOf("INSERT INTO role ");
    if (start < 0 || end < start) throw new Error("Could not locate schema-only DDL in srca_schema.sql");
    let result;
    await db.transaction(async trx => {
        await trx.raw("SET LOCAL statement_timeout = '30s'");
        await trx.raw("CREATE SCHEMA ??", [schema]);
        await trx.raw("SET LOCAL search_path TO ??, public", [schema]);
        await trx.raw(file.slice(start, end));
        const expected = await snapshot(trx, schema);
        // pg_get_constraintdef and pg_get_viewdef qualify names outside the
        // search path. Compare both schemas with their own search path first.
        await trx.raw("SET LOCAL search_path TO srca, public");
        const actual = await snapshot(trx, "srca");
        result = comparison(expected, actual, schema);
        await trx.rollback();
    });
    console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error("Comparison failed:", error.message); process.exitCode = 1; }).finally(() => db.destroy());
