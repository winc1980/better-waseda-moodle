import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { IndexedDbSyncRecordStore } from "./store";
import { TargetSyncRecord, makeRecordKey } from "./types";

const makeRecord = (overrides: Partial<TargetSyncRecord> = {}): TargetSyncRecord => {
    const itemKey = overrides.itemKey ?? "101:2001:course_content:doc.pdf";
    const targetId = overrides.targetId ?? "local_downloads";
    return {
        recordKey: makeRecordKey(targetId, itemKey),
        targetId,
        itemKey,
        courseId: 101,
        moduleId: 2001,
        sourceType: "course_content",
        filename: "doc.pdf",
        relativePath: "WasedaMoodle/Course/Section/doc.pdf",
        targetFileId: 1,
        filesize: 500,
        timemodified: 1700000000,
        status: "synced",
        lastSyncedAt: 1700000000000,
        retryCount: 0,
        ...overrides,
    };
};

describe("IndexedDbSyncRecordStore", () => {
    it("put/get/by_courseId/by_moduleId/by_status/delete/clear が動作する", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_material_sync_test_${Date.now()}`);
        const r1 = makeRecord({ courseId: 101, moduleId: 2001, status: "synced" });
        const r2 = makeRecord({
            itemKey: "101:2002:assign_intro:spec.pdf",
            courseId: 101,
            moduleId: 2002,
            sourceType: "assign_intro",
            filename: "spec.pdf",
            status: "failed",
            retryCount: 1,
        });
        const r3 = makeRecord({
            itemKey: "202:3001:course_content:other.pdf",
            courseId: 202,
            moduleId: 3001,
            status: "synced",
        });

        await store.putRecord(r1);
        await store.putRecord(r2);
        await store.putRecord(r3);

        expect(await store.getRecord(r1.recordKey)).toEqual(r1);
        expect(await store.getRecordsByCourse(101, "local_downloads")).toHaveLength(2);
        expect(await store.getRecordsByModule(2002, "local_downloads")).toEqual([r2]);
        expect(await store.getRecordsByStatus("failed", "local_downloads")).toEqual([r2]);

        await store.deleteRecord(r2.recordKey);
        expect(await store.getRecord(r2.recordKey)).toBeUndefined();

        await store.clear();
        expect(await store.getAllRecords()).toEqual([]);
    });
});
