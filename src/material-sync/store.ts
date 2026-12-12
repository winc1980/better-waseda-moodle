import { SyncTargetId, TargetSyncRecord, TargetSyncRecordStatus } from "./types";

export const MATERIAL_SYNC_DB_NAME = "bwm_material_sync";
export const MATERIAL_SYNC_DB_VERSION = 1;
export const SYNCED_FILES_STORE_NAME = "synced_files";

export interface SyncRecordStore {
    getRecord(recordKey: string): Promise<TargetSyncRecord | undefined>;
    getAllRecords(targetId?: SyncTargetId): Promise<TargetSyncRecord[]>;
    getRecordsByCourse(courseId: number, targetId?: SyncTargetId): Promise<TargetSyncRecord[]>;
    getRecordsByModule(moduleId: number, targetId?: SyncTargetId): Promise<TargetSyncRecord[]>;
    getRecordsByStatus(status: TargetSyncRecordStatus, targetId?: SyncTargetId): Promise<TargetSyncRecord[]>;
    putRecord(record: TargetSyncRecord): Promise<void>;
    deleteRecord(recordKey: string): Promise<void>;
    clear(): Promise<void>;
}

/**
 * IndexedDB（DB `bwm_material_sync` / store `synced_files`）による同期記録永続化ストア。
 */
export class IndexedDbSyncRecordStore implements SyncRecordStore {
    private dbPromise: Promise<IDBDatabase> | null = null;

    constructor(private readonly dbName = MATERIAL_SYNC_DB_NAME) {}

    private openDb(): Promise<IDBDatabase> {
        if (this.dbPromise) {
            return this.dbPromise;
        }

        this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(this.dbName, MATERIAL_SYNC_DB_VERSION);

            request.onupgradeneeded = () => {
                const db = request.result;
                let store: IDBObjectStore;
                if (!db.objectStoreNames.contains(SYNCED_FILES_STORE_NAME)) {
                    store = db.createObjectStore(SYNCED_FILES_STORE_NAME, { keyPath: "recordKey" });
                } else {
                    store = request.transaction!.objectStore(SYNCED_FILES_STORE_NAME);
                }

                if (!store.indexNames.contains("by_courseId")) {
                    store.createIndex("by_courseId", "courseId", { unique: false });
                }
                if (!store.indexNames.contains("by_moduleId")) {
                    store.createIndex("by_moduleId", "moduleId", { unique: false });
                }
                if (!store.indexNames.contains("by_status")) {
                    store.createIndex("by_status", "status", { unique: false });
                }
            };

            request.onsuccess = () => {
                resolve(request.result);
            };
            request.onerror = () => {
                this.dbPromise = null;
                reject(request.error);
            };
        });

        return this.dbPromise;
    }

    async getRecord(recordKey: string): Promise<TargetSyncRecord | undefined> {
        const db = await this.openDb();
        return new Promise<TargetSyncRecord | undefined>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readonly");
            const req = tx.objectStore(SYNCED_FILES_STORE_NAME).get(recordKey);
            req.onsuccess = () => resolve(req.result as TargetSyncRecord | undefined);
            req.onerror = () => reject(req.error);
        });
    }

    async getAllRecords(targetId?: SyncTargetId): Promise<TargetSyncRecord[]> {
        const db = await this.openDb();
        const records = await new Promise<TargetSyncRecord[]>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readonly");
            const req = tx.objectStore(SYNCED_FILES_STORE_NAME).getAll();
            req.onsuccess = () => resolve((req.result as TargetSyncRecord[]) ?? []);
            req.onerror = () => reject(req.error);
        });
        return targetId ? records.filter((r) => r.targetId === targetId) : records;
    }

    async getRecordsByCourse(courseId: number, targetId?: SyncTargetId): Promise<TargetSyncRecord[]> {
        const db = await this.openDb();
        const records = await new Promise<TargetSyncRecord[]>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readonly");
            const index = tx.objectStore(SYNCED_FILES_STORE_NAME).index("by_courseId");
            const req = index.getAll(courseId);
            req.onsuccess = () => resolve((req.result as TargetSyncRecord[]) ?? []);
            req.onerror = () => reject(req.error);
        });
        return targetId ? records.filter((r) => r.targetId === targetId) : records;
    }

    async getRecordsByModule(moduleId: number, targetId?: SyncTargetId): Promise<TargetSyncRecord[]> {
        const db = await this.openDb();
        const records = await new Promise<TargetSyncRecord[]>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readonly");
            const index = tx.objectStore(SYNCED_FILES_STORE_NAME).index("by_moduleId");
            const req = index.getAll(moduleId);
            req.onsuccess = () => resolve((req.result as TargetSyncRecord[]) ?? []);
            req.onerror = () => reject(req.error);
        });
        return targetId ? records.filter((r) => r.targetId === targetId) : records;
    }

    async getRecordsByStatus(status: TargetSyncRecordStatus, targetId?: SyncTargetId): Promise<TargetSyncRecord[]> {
        const db = await this.openDb();
        const records = await new Promise<TargetSyncRecord[]>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readonly");
            const index = tx.objectStore(SYNCED_FILES_STORE_NAME).index("by_status");
            const req = index.getAll(status);
            req.onsuccess = () => resolve((req.result as TargetSyncRecord[]) ?? []);
            req.onerror = () => reject(req.error);
        });
        return targetId ? records.filter((r) => r.targetId === targetId) : records;
    }

    async putRecord(record: TargetSyncRecord): Promise<void> {
        const db = await this.openDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readwrite");
            tx.objectStore(SYNCED_FILES_STORE_NAME).put(record);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async deleteRecord(recordKey: string): Promise<void> {
        const db = await this.openDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readwrite");
            tx.objectStore(SYNCED_FILES_STORE_NAME).delete(recordKey);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    async clear(): Promise<void> {
        const db = await this.openDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(SYNCED_FILES_STORE_NAME, "readwrite");
            tx.objectStore(SYNCED_FILES_STORE_NAME).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }
}
