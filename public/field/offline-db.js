// =====================================================================
// public/field/offline-db.js: the field app's storage ON THE PHONE.
// Entries are saved in IndexedDB (the browser's built-in database), so a
// field officer can record visits with no signal. They stay here until
// field.js syncs them to the server. Each entry's key is its client_uuid,
// which the server also uses to avoid saving a retried entry twice.
// =====================================================================
// Local database configuration
// Changing DB_VERSION runs onupgradeneeded again (for future changes to the
// stored shape).
const DB_NAME = "srca-field-app";
const DB_VERSION = 1;
const STORE_NAME = "entries";

// Retrieve the current staff member's ID.
// Several staff can share one phone, so every entry is tagged with the
// signed-in staff id (set on the page body by the server).
function getCurrentStaffId() {
    const staffId = Number(document.body.dataset.staffId);

    if (!Number.isInteger(staffId) || staffId <= 0) {
        throw new Error("No authenticated staff member found.");
    }

    return staffId;
}

// Open or create the local IndexedDB database
function openOfflineDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

        // First run on this phone: create the entries store, with an index on
        // sync_status so waiting entries can be found quickly.
        request.onupgradeneeded = () => {
            const db = request.result;

            if (!db.objectStoreNames.contains(STORE_NAME)) {
                const store = db.createObjectStore(STORE_NAME, {
                    keyPath: "client_uuid"
                });

                store.createIndex("sync_status", "sync_status", {
                    unique: false
                });
            }
        };

        request.onsuccess = () => {
            resolve(request.result);
        };

        request.onerror = () => {
            reject(request.error);
        };
    });
}

// Save an entry to the device
// put() adds a new entry or replaces one with the same client_uuid, so
// saving an edited entry never creates a duplicate.
async function saveOfflineEntry(entry) {
    const db = await openOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);

        store.put({
            ...entry,
            recorded_by: getCurrentStaffId()
        });

        transaction.oncomplete = () => {
            db.close();
            resolve(entry);
        };

        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };

        transaction.onabort = () => {
            db.close();
            reject(transaction.error);
        };
    });
}

// Retrieve all entries saved on the device
// Only this staff member's entries are returned, never a colleague's.
async function getOfflineEntries() {
    const db = await openOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, "readonly");
        const store = transaction.objectStore(STORE_NAME);
        const request = store.getAll();

        request.onsuccess = () => {
            const staffId = getCurrentStaffId();

            const entries = request.result.filter(entry =>
                entry.recorded_by === staffId
            );

            resolve(entries);
        };

        transaction.oncomplete = () => {
            db.close();
        };

        transaction.onerror = () => {
            db.close();
            reject(transaction.error);
        };
    });
}

// Retrieve entries that still need to be synchronized
async function getPendingEntries() {
    const entries = await getOfflineEntries();

    return entries.filter(entry =>
        entry.sync_status === "pending"
    );
}