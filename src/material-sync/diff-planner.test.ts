import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    (globalThis as { browser?: unknown }).browser = {
        i18n: {
            getMessage: (key: string) => (key === "locale" ? "ja" : key),
        },
    };
});

import { planMaterialSyncDiff } from "./diff-planner";
import { DEFAULT_MATERIAL_SYNC_SETTINGS } from "./settings";
import { RemoteMaterialItem, TargetSyncRecord, makeRecordKey } from "./types";

const makeItem = (overrides: Partial<RemoteMaterialItem> = {}): RemoteMaterialItem => ({
    itemKey: "101:2001:course_content:week1.pdf",
    courseId: 101,
    courseName: "情報数学",
    courseYear: 2026,
    sectionNumber: 1,
    sectionName: "第1回",
    moduleId: 2001,
    moduleName: "resource",
    activityTitle: "資料1",
    sourceType: "course_content",
    filename: "week1.pdf",
    filepath: "/",
    fileurl: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/10/mod_resource/content/1/week1.pdf",
    filesize: 2048,
    timemodified: 1700000000,
    ...overrides,
});

const makeSyncedRecord = (
    item: RemoteMaterialItem,
    overrides: Partial<TargetSyncRecord> = {}
): TargetSyncRecord => ({
    recordKey: makeRecordKey("local_downloads", item.itemKey),
    targetId: "local_downloads",
    itemKey: item.itemKey,
    courseId: item.courseId,
    moduleId: item.moduleId,
    sourceType: item.sourceType,
    filename: item.filename,
    relativePath: `WasedaMoodle/${item.courseName}/${item.sectionName}/${item.filename}`,
    targetFileId: 42,
    filesize: item.filesize,
    timemodified: item.timemodified,
    status: "synced",
    lastSyncedAt: 1700000100000,
    retryCount: 0,
    ...overrides,
});

describe("planMaterialSyncDiff", () => {
    it("new / updated / unchanged / ローカル削除済み / サイズ上限 / 除外拡張子を正しく分類する", () => {
        const newItem = makeItem({ itemKey: "101:1:course_content:new.pdf", moduleId: 1, filename: "new.pdf" });
        const updatedTimeItem = makeItem({
            itemKey: "101:2:course_content:updated_time.pdf",
            moduleId: 2,
            filename: "updated_time.pdf",
            timemodified: 1700009999,
        });
        const updatedSizeItem = makeItem({
            itemKey: "101:3:course_content:updated_size.pdf",
            moduleId: 3,
            filename: "updated_size.pdf",
            filesize: 9999,
        });
        const unchangedItem = makeItem({
            itemKey: "101:4:course_content:unchanged.pdf",
            moduleId: 4,
            filename: "unchanged.pdf",
        });
        const deletedLocallyItem = makeItem({
            itemKey: "101:5:course_content:deleted.pdf",
            moduleId: 5,
            filename: "deleted.pdf",
        });
        const hugeItem = makeItem({
            itemKey: "101:6:course_content:huge.zip",
            moduleId: 6,
            filename: "huge.zip",
            filesize: DEFAULT_MATERIAL_SYNC_SETTINGS.maxFileSizeBytes + 1,
        });
        const excludedVideoItem = makeItem({
            itemKey: "101:7:course_content:lecture.MP4",
            moduleId: 7,
            filename: "lecture.MP4",
        });

        const existing = new Map<string, TargetSyncRecord>([
            [updatedTimeItem.itemKey, makeSyncedRecord(updatedTimeItem, { timemodified: 1700000000 })],
            [updatedSizeItem.itemKey, makeSyncedRecord(updatedSizeItem, { filesize: 2048 })],
            [unchangedItem.itemKey, makeSyncedRecord(unchangedItem)],
            [deletedLocallyItem.itemKey, makeSyncedRecord(deletedLocallyItem)],
        ]);

        const plan = planMaterialSyncDiff(
            [newItem, updatedTimeItem, updatedSizeItem, unchangedItem, deletedLocallyItem, hugeItem, excludedVideoItem],
            existing,
            DEFAULT_MATERIAL_SYNC_SETTINGS,
            { locallyDeletedItemKeys: new Set([deletedLocallyItem.itemKey]) }
        );

        const byKey = new Map(plan.entries.map((e) => [e.item.itemKey, e]));

        expect(byKey.get(newItem.itemKey)).toMatchObject({ action: "download", reason: "new" });
        expect(byKey.get(updatedTimeItem.itemKey)).toMatchObject({ action: "download", reason: "updated" });
        expect(byKey.get(updatedSizeItem.itemKey)).toMatchObject({ action: "download", reason: "updated" });
        expect(byKey.get(unchangedItem.itemKey)).toMatchObject({ action: "skip", reason: "unchanged" });
        expect(byKey.get(deletedLocallyItem.itemKey)).toMatchObject({
            action: "skip",
            reason: "user_deleted_locally",
        });
        expect(byKey.get(hugeItem.itemKey)).toMatchObject({ action: "skip", reason: "exceeds_max_size" });
        expect(byKey.get(excludedVideoItem.itemKey)).toMatchObject({ action: "skip", reason: "excluded_extension" });
        expect(plan.toDownload).toHaveLength(3);
        expect(plan.toSkip).toHaveLength(4);
    });

    it("ローカル削除済みファイルは force=true のときのみ再取得対象になる", () => {
        const item = makeItem({ itemKey: "101:5:course_content:deleted.pdf", moduleId: 5, filename: "deleted.pdf" });
        const existing = new Map<string, TargetSyncRecord>([
            [item.itemKey, makeSyncedRecord(item, { userDeletedLocally: true })],
        ]);

        const normalPlan = planMaterialSyncDiff([item], existing, DEFAULT_MATERIAL_SYNC_SETTINGS);
        expect(normalPlan.toDownload).toHaveLength(0);
        expect(normalPlan.entries[0].reason).toBe("user_deleted_locally");

        const forcePlan = planMaterialSyncDiff([item], existing, DEFAULT_MATERIAL_SYNC_SETTINGS, { force: true });
        expect(forcePlan.toDownload).toHaveLength(1);
        expect(forcePlan.entries[0].reason).toBe("force_redownload");
    });

    it("retryFailedOnly=true の場合は failed 記録のみをダウンロード対象にする", () => {
        const failedItem = makeItem({ itemKey: "101:10:course_content:fail.pdf", moduleId: 10, filename: "fail.pdf" });
        const newItem = makeItem({ itemKey: "101:11:course_content:new.pdf", moduleId: 11, filename: "new.pdf" });

        const existing = new Map<string, TargetSyncRecord>([
            [failedItem.itemKey, makeSyncedRecord(failedItem, { status: "failed", retryCount: 1 })],
        ]);

        const plan = planMaterialSyncDiff([failedItem, newItem], existing, DEFAULT_MATERIAL_SYNC_SETTINGS, {
            retryFailedOnly: true,
        });

        expect(plan.toDownload.map((e) => e.item.itemKey)).toEqual([failedItem.itemKey]);
        expect(plan.toDownload[0].reason).toBe("retry");
        expect(plan.toSkip.map((e) => e.item.itemKey)).toEqual([newItem.itemKey]);
    });
});
