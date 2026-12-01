// Local database configuration
const DB_NAME = "srca-field-app";
const DB_VERSION = 1;
const STORE_NAME = "entries";

// Open or create the local IndexedDB database
function openOfflineDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);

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
async function saveOfflineEntry(entry) {
    const db = await openOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);

        store.put(entry);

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
async function getOfflineEntries() {
    const db = await openOfflineDB();

    return new Promise((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, "readonly");
        const store = transaction.objectStore(STORE_NAME);
        const request = store.getAll();

        request.onsuccess = () => {
            resolve(request.result);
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