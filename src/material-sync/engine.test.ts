import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MoodleCourse } from "@/common/course/provider/moodle";
import { LoginRequiredError } from "@/common/error";

vi.hoisted(() => {
    (globalThis as { browser?: unknown }).browser = {
        i18n: {
            getMessage: (key: string) => (key === "locale" ? "ja" : key),
        },
    };
});

vi.mock("@/common/util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

import {
    MATERIAL_SYNC_LOCK_KEY,
    MATERIAL_SYNC_STATE_KEY,
    SYNC_LOCK_LEASE_MS,
    cancelMaterialSync,
    getMaterialSyncState,
    startMaterialSync,
} from "./engine";
import { DEFAULT_MATERIAL_SYNC_SETTINGS } from "./settings";
import { CourseMaterialSource } from "./source/CourseMaterialSource";
import { IndexedDbSyncRecordStore } from "./store";
import { SyncTargetAdapter } from "./targets/SyncTargetAdapter";
import { RemoteMaterialItem } from "./types";

const makeCourse = (id: number, name: string): MoodleCourse => ({
    id,
    wasedaId: undefined,
    name,
    date: { start: new Date(2026, 3, 1).getTime(), end: new Date(2026, 6, 31).getTime() },
    moodleUrl: undefined,
    courseImageUrl: undefined,
    year: 2026,
    hidden: false,
});

const makeMaterial = (courseId: number, moduleId: number, filename: string): RemoteMaterialItem => ({
    itemKey: `${courseId}:${moduleId}:course_content:${filename}`,
    courseId,
    courseName: `Course ${courseId}`,
    courseYear: 2026,
    sectionNumber: 1,
    sectionName: "第1回",
    moduleId,
    moduleName: "resource",
    activityTitle: filename,
    sourceType: "course_content",
    filename,
    filepath: "/",
    fileurl: `https://wsdmoodle.waseda.jp/webservice/pluginfile.php/${moduleId}/mod_resource/content/1/${filename}`,
    filesize: 1000,
    timemodified: 1700000000,
});

describe("startMaterialSync engine", () => {
    let localStore: Record<string, unknown>;
    let tabsCreateMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        localStore = {};
        tabsCreateMock = vi.fn();

        vi.stubGlobal("browser", {
            storage: {
                local: {
                    get: vi.fn((keys?: string | string[]) => {
                        if (typeof keys === "string") {
                            return Promise.resolve({ [keys]: localStore[keys] });
                        }
                        if (Array.isArray(keys)) {
                            const out: Record<string, unknown> = {};
                            for (const k of keys) {
                                out[k] = localStore[k];
                            }
                            return Promise.resolve(out);
                        }
                        return Promise.resolve({ ...localStore });
                    }),
                    set: vi.fn((items: Record<string, unknown>) => {
                        Object.assign(localStore, items);
                        return Promise.resolve();
                    }),
                    remove: vi.fn((key: string) => {
                        delete localStore[key];
                        return Promise.resolve();
                    }),
                },
            },
            tabs: {
                create: tabsCreateMock,
            },
            i18n: {
                getMessage: vi.fn((key: string) => (key === "locale" ? "ja" : key)),
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("一部ファイルが失敗しても残りを継続し、失敗分のみ再試行できる", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_engine_partial_${Date.now()}`);
        const itemOk = makeMaterial(101, 1, "ok.pdf");
        const itemFail = makeMaterial(101, 2, "flaky.pdf");

        const source: CourseMaterialSource = {
            id: "mock",
            listCourses: () => Promise.resolve([makeCourse(101, "アルゴリズム")]),
            listCourseMaterials: () => Promise.resolve([itemOk, itemFail]),
        };

        let shouldFailFlaky = true;
        const savedFiles: string[] = [];
        const adapter: SyncTargetAdapter = {
            targetId: "local_downloads",
            saveFile: ({ item }) => {
                if (item.filename === "flaky.pdf" && shouldFailFlaky) {
                    return Promise.reject(new Error("temporary failure"));
                }
                savedFiles.push(item.filename);
                return Promise.resolve({ targetFileId: item.moduleId, usedAuthMethod: "cookie" });
            },
        };

        const run1 = await startMaterialSync(
            { courseIds: [101] },
            {
                source,
                adapter,
                store,
                getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
                getCourseNameOverrides: () => ({}),
                now: () => new Date(2026, 4, 15).getTime(),
            }
        );

        expect(run1.status).toBe("partial_failure");
        expect(run1.completedFiles).toBe(1);
        expect(run1.failedFiles).toBe(1);
        expect(savedFiles).toEqual(["ok.pdf"]);
        expect(localStore[MATERIAL_SYNC_LOCK_KEY]).toBeUndefined();

        // 失敗分のみ再試行
        shouldFailFlaky = false;
        savedFiles.length = 0;
        const run2 = await startMaterialSync(
            { courseIds: [101], retryFailedOnly: true },
            {
                source,
                adapter,
                store,
                getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
                getCourseNameOverrides: () => ({}),
                now: () => new Date(2026, 4, 15).getTime() + 5000,
            }
        );

        expect(run2.status).toBe("succeeded");
        expect(run2.completedFiles).toBe(1);
        expect(run2.skippedFiles).toBe(1);
        expect(savedFiles).toEqual(["flaky.pdf"]);
    });

    it("未ログイン時はタブを開かず auth_required で終了する", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_engine_auth_${Date.now()}`);
        const source: CourseMaterialSource = {
            id: "mock",
            listCourses: () => Promise.reject(new LoginRequiredError()),
            listCourseMaterials: () => Promise.resolve([]),
        };
        const adapter: SyncTargetAdapter = {
            targetId: "local_downloads",
            saveFile: () => Promise.resolve({ targetFileId: 1, usedAuthMethod: "cookie" }),
        };

        const result = await startMaterialSync(
            {},
            {
                source,
                adapter,
                store,
                getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
                getCourseNameOverrides: () => ({}),
            }
        );

        expect(result.status).toBe("auth_required");
        expect(tabsCreateMock).not.toHaveBeenCalled();
        expect(localStore[MATERIAL_SYNC_LOCK_KEY]).toBeUndefined();
    });

    it("キャンセル要求で途中終了し status=cancelled を記録する", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_engine_cancel_${Date.now()}`);
        const item1 = makeMaterial(101, 1, "first.pdf");
        const item2 = makeMaterial(101, 2, "second.pdf");

        const source: CourseMaterialSource = {
            id: "mock",
            listCourses: () => Promise.resolve([makeCourse(101, "テスト科目")]),
            listCourseMaterials: () => Promise.resolve([item1, item2]),
        };

        const saved: string[] = [];
        const adapter: SyncTargetAdapter = {
            targetId: "local_downloads",
            saveFile: async ({ item }) => {
                saved.push(item.filename);
                await cancelMaterialSync();
                return { targetFileId: item.moduleId, usedAuthMethod: "cookie" };
            },
        };

        const result = await startMaterialSync(
            { courseIds: [101] },
            {
                source,
                adapter,
                store,
                getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
                getCourseNameOverrides: () => ({}),
            }
        );

        expect(result.status).toBe("cancelled");
        expect(result.cancelRequested).toBe(true);
        expect(saved).toEqual(["first.pdf"]);
    });

    it("同一プロセス内で startMaterialSync を連打しても二重同期にならず1回だけ実行される", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_engine_double_${Date.now()}`);
        const item = makeMaterial(101, 1, "doc.pdf");

        let listCoursesCalls = 0;
        let releaseCourses!: () => void;
        const coursesGate = new Promise<void>((resolve) => {
            releaseCourses = resolve;
        });

        const source: CourseMaterialSource = {
            id: "mock",
            listCourses: async () => {
                listCoursesCalls++;
                await coursesGate;
                return [makeCourse(101, "テスト科目")];
            },
            listCourseMaterials: () => Promise.resolve([item]),
        };

        let saveFileCalls = 0;
        const adapter: SyncTargetAdapter = {
            targetId: "local_downloads",
            saveFile: ({ item: targetItem }) => {
                saveFileCalls++;
                return Promise.resolve({ targetFileId: targetItem.moduleId, usedAuthMethod: "cookie" });
            },
        };

        const deps = {
            source,
            adapter,
            store,
            getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
            getCourseNameOverrides: () => ({}),
        };

        // 同期的に3回連続起動（ボタン連打を模擬）
        const p1 = startMaterialSync({ courseIds: [101] }, deps);
        const p2 = startMaterialSync({ courseIds: [101] }, deps);
        const p3 = startMaterialSync({ courseIds: [101] }, deps);

        // 2回目・3回目は in-flight 排他で即座に running 状態を返す
        const [r2, r3] = await Promise.all([p2, p3]);
        expect(r2.status).toBe("running");
        expect(r3.status).toBe("running");

        releaseCourses();
        const r1 = await p1;

        expect(r1.status).toBe("succeeded");
        expect(listCoursesCalls).toBe(1);
        expect(saveFileCalls).toBe(1);
    });

    it("SW停止等でリース切れのまま残った running 状態は getMaterialSyncState で interrupted へ遷移する", async () => {
        const oldStartedAt = 1_700_000_000_000;
        localStore[MATERIAL_SYNC_STATE_KEY] = {
            jobId: "stale_job_1",
            trigger: "manual",
            status: "running",
            phase: "downloading",
            startedAt: oldStartedAt,
            updatedAt: oldStartedAt,
            cancelRequested: false,
            totalCourses: 2,
            completedCourses: 1,
            totalFiles: 5,
            completedFiles: 2,
            skippedFiles: 0,
            failedFiles: 0,
            currentCourseName: "科目A",
            currentFileName: "slide.pdf",
        };
        localStore[MATERIAL_SYNC_LOCK_KEY] = {
            jobId: "stale_job_1",
            acquiredAt: oldStartedAt,
            expiresAt: oldStartedAt + SYNC_LOCK_LEASE_MS,
        };

        const afterLease = oldStartedAt + SYNC_LOCK_LEASE_MS + 1000;
        const recovered = await getMaterialSyncState(() => afterLease);

        expect(recovered?.status).toBe("interrupted");
        expect(recovered?.phase).toBe("completed");
        expect(recovered?.finishedAt).toBe(afterLease);
        expect((localStore[MATERIAL_SYNC_STATE_KEY] as { status: string }).status).toBe("interrupted");
        expect(localStore[MATERIAL_SYNC_LOCK_KEY]).toBeUndefined();
    });

    it("1コースで accessexception が起きても auth_required で停止せず他コースの同期を継続する", async () => {
        const store = new IndexedDbSyncRecordStore(`bwm_engine_access_${Date.now()}`);
        const itemCourse2 = makeMaterial(202, 20, "ok_course2.pdf");

        const source: CourseMaterialSource = {
            id: "mock",
            listCourses: () => Promise.resolve([makeCourse(101, "権限エラー科目"), makeCourse(202, "正常科目")]),
            listCourseMaterials: (course) => {
                if (course.id === 101) {
                    return Promise.reject(
                        new Error(
                            "Moodle API error: Access control exception (exception: webservice_access_exception, errorcode: accessexception)"
                        )
                    );
                }
                return Promise.resolve([itemCourse2]);
            },
        };

        const saved: string[] = [];
        const adapter: SyncTargetAdapter = {
            targetId: "local_downloads",
            saveFile: ({ item }) => {
                saved.push(item.filename);
                return Promise.resolve({ targetFileId: item.moduleId, usedAuthMethod: "cookie" });
            },
        };

        const result = await startMaterialSync(
            { courseIds: [101, 202] },
            {
                source,
                adapter,
                store,
                getSettings: () => Promise.resolve(DEFAULT_MATERIAL_SYNC_SETTINGS),
                getCourseNameOverrides: () => ({}),
            }
        );

        expect(result.status).toBe("partial_failure");
        expect(result.completedCourses).toBe(2);
        expect(result.completedFiles).toBe(1);
        expect(saved).toEqual(["ok_course2.pdf"]);
    });
});
