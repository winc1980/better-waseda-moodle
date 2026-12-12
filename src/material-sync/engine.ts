import { ConfigKey, getConfig } from "@/common/config/config";
import { MoodleCourse } from "@/common/course/provider/moodle";
import { planMaterialSyncDiff } from "./diff-planner";
import { resolveCourseName } from "./path-sanitizer";
import { getMaterialSyncSettings, selectDefaultTargetCourses } from "./settings";
import { CourseMaterialSource } from "./source/CourseMaterialSource";
import { MobileApiMaterialSource, isAuthError } from "./source/MobileApiMaterialSource";
import { IndexedDbSyncRecordStore, SyncRecordStore } from "./store";
import { LocalDownloadsAdapter } from "./targets/LocalDownloadsAdapter";
import { SyncTargetAdapter } from "./targets/SyncTargetAdapter";
import {
    MATERIAL_SYNC_LOCK_KEY,
    MATERIAL_SYNC_STATE_KEY,
    MaterialSyncSettings,
    RemoteMaterialItem,
    StartMaterialSyncOptions,
    SyncJobState,
    SyncLock,
    TargetSyncRecord,
    makeRecordKey,
} from "./types";

export { MATERIAL_SYNC_LOCK_KEY, MATERIAL_SYNC_STATE_KEY };
export const SYNC_LOCK_LEASE_MS = 90 * 1000;
const PROGRESS_HEARTBEAT_MIN_INTERVAL_MS = 10 * 1000;

/** 同一 Service Worker プロセス内での二重起動を防ぐ同期排他状態 */
let inFlightSyncJob: { jobId: string; state: SyncJobState } | null = null;
let activeCancelJobId: string | null = null;

/**
 * 現在の同期ジョブ状態を storage.local から取得する。
 * SW 停止等により `running` のままリース切れとなったジョブを検知した場合は `interrupted` へ遷移させて永続化する。
 *
 * @param nowFn - 現在時刻を返す関数（テスト用）
 * @returns 現在の SyncJobState または null
 */
export async function getMaterialSyncState(nowFn: () => number = () => Date.now()): Promise<SyncJobState | null> {
    const stored = await browser.storage.local.get([MATERIAL_SYNC_STATE_KEY, MATERIAL_SYNC_LOCK_KEY]);
    const state = stored[MATERIAL_SYNC_STATE_KEY] as SyncJobState | undefined;
    if (!state) {
        return null;
    }

    if (state.status === "running" && inFlightSyncJob?.jobId !== state.jobId) {
        const now = nowFn();
        const lock = stored[MATERIAL_SYNC_LOCK_KEY] as SyncLock | undefined;
        const lockExpiredOrMissing = !lock || lock.jobId !== state.jobId || lock.expiresAt <= now;
        const heartbeatStale = now - state.updatedAt >= SYNC_LOCK_LEASE_MS;

        if (lockExpiredOrMissing || heartbeatStale) {
            const interruptedState: SyncJobState = {
                ...state,
                status: "interrupted",
                phase: "completed",
                updatedAt: now,
                finishedAt: now,
                currentCourseName: undefined,
                currentFileName: undefined,
                errorMessage: state.errorMessage ?? "Sync job was interrupted (lease expired)",
            };
            await browser.storage.local.set({ [MATERIAL_SYNC_STATE_KEY]: interruptedState });
            if (lock && lock.jobId === state.jobId) {
                await browser.storage.local.remove(MATERIAL_SYNC_LOCK_KEY);
            }
            return interruptedState;
        }
    }

    return state;
}

/**
 * 同期ジョブ状態を storage.local へ保存し、ロックのリースも更新する。
 *
 * @param state - 保存する状態
 * @param renewLock - ロックリースを延長するか
 * @param nowFn - 現在時刻を返す関数
 */
async function persistSyncState(
    state: SyncJobState,
    renewLock = false,
    nowFn: () => number = () => Date.now()
): Promise<void> {
    const payload: Record<string, unknown> = {
        [MATERIAL_SYNC_STATE_KEY]: state,
    };
    if (renewLock) {
        const now = nowFn();
        const lock: SyncLock = {
            jobId: state.jobId,
            acquiredAt: state.startedAt,
            expiresAt: now + SYNC_LOCK_LEASE_MS,
        };
        payload[MATERIAL_SYNC_LOCK_KEY] = lock;
    }
    await browser.storage.local.set(payload);
}

/**
 * 同期ロック（90秒リース）の取得を試みる。
 * 同一プロセス内の排他は `inFlightSyncJob` で事前に確保済みであること。
 *
 * @param jobId - 新規ジョブID
 * @param nowFn - 現在時刻を返す関数
 * @returns ロック取得に成功したら true
 */
async function tryAcquireSyncLock(jobId: string, nowFn: () => number = () => Date.now()): Promise<boolean> {
    const now = nowFn();
    const stored = (await browser.storage.local.get(MATERIAL_SYNC_LOCK_KEY))[MATERIAL_SYNC_LOCK_KEY] as
        | SyncLock
        | undefined;

    if (stored && stored.expiresAt > now) {
        return false;
    }

    const lock: SyncLock = {
        jobId,
        acquiredAt: now,
        expiresAt: now + SYNC_LOCK_LEASE_MS,
    };
    await browser.storage.local.set({ [MATERIAL_SYNC_LOCK_KEY]: lock });
    return true;
}

/**
 * 自分が保持している同期ロックを解放する。
 *
 * @param jobId - ジョブID
 */
async function releaseSyncLock(jobId: string): Promise<void> {
    const stored = (await browser.storage.local.get(MATERIAL_SYNC_LOCK_KEY))[MATERIAL_SYNC_LOCK_KEY] as
        | SyncLock
        | undefined;
    if (stored && stored.jobId === jobId) {
        await browser.storage.local.remove(MATERIAL_SYNC_LOCK_KEY);
    }
}

/**
 * 指定ジョブに対してキャンセルが要求されているかを確認する。
 *
 * @param jobId - ジョブID
 * @returns キャンセル要求があれば true
 */
async function isCancelRequested(jobId: string): Promise<boolean> {
    if (activeCancelJobId === jobId) {
        return true;
    }
    const stored = (await browser.storage.local.get(MATERIAL_SYNC_STATE_KEY))[MATERIAL_SYNC_STATE_KEY] as
        | SyncJobState
        | undefined;
    return stored?.jobId === jobId && stored.cancelRequested === true;
}

/**
 * 実行中の資料同期ジョブにキャンセル要求を出す。
 *
 * @returns キャンセル要求を受け付けた場合は true
 */
export async function cancelMaterialSync(): Promise<boolean> {
    const current = await getMaterialSyncState();
    if (!current || current.status !== "running") {
        return false;
    }
    activeCancelJobId = current.jobId;
    await persistSyncState({
        ...current,
        cancelRequested: true,
        updatedAt: Date.now(),
    });
    return true;
}

/**
 * 安全に CourseNameOverrides を取得する（テスト等で config 未初期化なら空オブジェクト）。
 *
 * @returns 科目名上書きマップ
 */
function safeGetCourseNameOverrides(): Readonly<Partial<Record<string, string>>> {
    try {
        return getConfig(ConfigKey.CourseNameOverrides);
    } catch {
        return {};
    }
}

export type MaterialSyncEngineDeps = {
    source?: CourseMaterialSource;
    adapter?: SyncTargetAdapter;
    store?: SyncRecordStore;
    getSettings?: () => Promise<MaterialSyncSettings>;
    getCourseNameOverrides?: () => Readonly<Partial<Record<string, string>>>;
    now?: () => number;
};

/**
 * 手動資料同期エンジンを実行する。
 * 同一 SW プロセス内の二重起動を同期的に排他したうえで storage.local リースロックを取得する。
 * 一部ファイルが失敗しても残りのファイルを継続し、未ログイン時はタブを開かず `auth_required` で終了する。
 *
 * @param options - 同期オプション
 * @param deps - テスト・拡張用の依存性注入
 * @returns 最終的な SyncJobState
 */
export async function startMaterialSync(
    options: StartMaterialSyncOptions = {},
    deps: MaterialSyncEngineDeps = {}
): Promise<SyncJobState> {
    // 同一プロセス内での二重起動（ボタン連打等）を最初の await より前に同期的に排他する
    if (inFlightSyncJob !== null) {
        return { ...inFlightSyncJob.state };
    }

    const nowFn = deps.now ?? (() => Date.now());
    const source = deps.source ?? new MobileApiMaterialSource();
    const adapter = deps.adapter ?? new LocalDownloadsAdapter();
    const store = deps.store ?? new IndexedDbSyncRecordStore();
    const getSettingsFn = deps.getSettings ?? getMaterialSyncSettings;
    const getOverridesFn = deps.getCourseNameOverrides ?? safeGetCourseNameOverrides;

    const startedAt = nowFn();
    const jobId = `sync_${startedAt}_${Math.random().toString(36).slice(2, 8)}`;
    const state: SyncJobState = {
        jobId,
        trigger: options.trigger ?? (options.retryFailedOnly ? "retry_failed" : "manual"),
        status: "running",
        phase: "fetching_courses",
        startedAt,
        updatedAt: startedAt,
        cancelRequested: false,
        totalCourses: 0,
        completedCourses: 0,
        totalFiles: 0,
        completedFiles: 0,
        skippedFiles: 0,
        failedFiles: 0,
    };

    // await 前に in-flight 登録を完了させる
    inFlightSyncJob = { jobId, state };

    let lockAcquired = false;
    const heartbeat = async (): Promise<void> => {
        state.updatedAt = nowFn();
        await persistSyncState({ ...state }, true, nowFn);
    };

    const finishWithStatus = async (status: SyncJobState["status"], errorMessage?: string): Promise<SyncJobState> => {
        const finishedAt = nowFn();
        state.status = status;
        state.phase = "completed";
        state.updatedAt = finishedAt;
        state.finishedAt = finishedAt;
        state.currentCourseName = undefined;
        state.currentFileName = undefined;
        if (errorMessage !== undefined) {
            state.errorMessage = errorMessage;
        }
        await persistSyncState({ ...state }, false, nowFn);
        return { ...state };
    };

    try {
        lockAcquired = await tryAcquireSyncLock(jobId, nowFn);
        if (!lockAcquired) {
            const existing = await getMaterialSyncState(nowFn);
            if (existing) {
                return existing;
            }
            throw new Error("Another material sync job is already running");
        }

        await heartbeat();

        const settings = await getSettingsFn();
        const overrides = getOverridesFn();

        // 1. コース一覧の取得
        let allCourses: MoodleCourse[];
        try {
            allCourses = await source.listCourses();
        } catch (error) {
            if (isAuthError(error)) {
                return await finishWithStatus("auth_required", error instanceof Error ? error.message : String(error));
            }
            throw error;
        }

        if (await isCancelRequested(jobId)) {
            state.cancelRequested = true;
            return await finishWithStatus("cancelled");
        }

        let targetCourses: MoodleCourse[];
        if (options.courseIds && options.courseIds.length > 0) {
            const idSet = new Set(options.courseIds);
            targetCourses = allCourses.filter((c) => idSet.has(c.id));
        } else if (settings.targetCourseIds !== null) {
            const idSet = new Set(settings.targetCourseIds);
            targetCourses = allCourses.filter((c) => idSet.has(c.id));
        } else {
            targetCourses = selectDefaultTargetCourses(allCourses, new Date(nowFn()));
        }

        state.totalCourses = targetCourses.length;
        state.phase = "fetching_materials";
        await heartbeat();

        // 2. 各コースの資料メタデータ取得（1 req/sec 直列）
        const remoteItems: RemoteMaterialItem[] = [];
        let courseErrors = 0;
        let lastCourseError: string | undefined;

        for (const course of targetCourses) {
            if (await isCancelRequested(jobId)) {
                state.cancelRequested = true;
                return await finishWithStatus("cancelled");
            }

            const displayName = resolveCourseName(course.id, course.name, overrides);
            state.currentCourseName = displayName;
            await heartbeat();

            try {
                const items = await source.listCourseMaterials(course, displayName);
                remoteItems.push(...items);
            } catch (error) {
                if (isAuthError(error)) {
                    return await finishWithStatus(
                        "auth_required",
                        error instanceof Error ? error.message : String(error)
                    );
                }
                courseErrors++;
                lastCourseError = error instanceof Error ? error.message : String(error);
            }

            state.completedCourses++;
            await heartbeat();
        }

        // 3. 差分計画（IndexedDB 記録 & ローカル削除確認）
        state.phase = "planning";
        state.currentCourseName = undefined;
        await heartbeat();

        const existingRecords = await store.getAllRecords(adapter.targetId);
        const existingByItemKey = new Map<string, TargetSyncRecord>();
        for (const rec of existingRecords) {
            existingByItemKey.set(rec.itemKey, rec);
        }

        const locallyDeletedItemKeys = new Set<string>();
        if (!options.force && adapter.isLocallyDeleted) {
            for (const item of remoteItems) {
                const existing = existingByItemKey.get(item.itemKey);
                if (existing?.status === "synced") {
                    const deleted = existing.userDeletedLocally || (await adapter.isLocallyDeleted(existing));
                    if (deleted) {
                        locallyDeletedItemKeys.add(item.itemKey);
                        if (!existing.userDeletedLocally) {
                            const marked: TargetSyncRecord = { ...existing, userDeletedLocally: true };
                            await store.putRecord(marked);
                            existingByItemKey.set(item.itemKey, marked);
                        }
                    }
                }
            }
        }

        const plan = planMaterialSyncDiff(remoteItems, existingByItemKey, settings, {
            force: options.force,
            retryFailedOnly: options.retryFailedOnly,
            locallyDeletedItemKeys,
            courseNameOverrides: overrides,
        });

        state.totalFiles = plan.entries.length;
        state.skippedFiles = plan.toSkip.length;
        state.phase = "downloading";
        await heartbeat();

        // 4. ダウンロード実行（1件失敗しても残りを継続）
        let lastFileError: string | undefined;

        for (const entry of plan.toDownload) {
            if (await isCancelRequested(jobId)) {
                state.cancelRequested = true;
                return await finishWithStatus("cancelled");
            }

            state.currentCourseName = entry.item.courseName;
            state.currentFileName = entry.item.filename;
            await heartbeat();

            const recordKey = makeRecordKey(adapter.targetId, entry.item.itemKey);
            const prevRecord = entry.existingRecord;

            const pendingRecord: TargetSyncRecord = {
                recordKey,
                targetId: adapter.targetId,
                itemKey: entry.item.itemKey,
                courseId: entry.item.courseId,
                moduleId: entry.item.moduleId,
                moduleInstanceId: entry.item.moduleInstanceId,
                sourceType: entry.item.sourceType,
                filename: entry.item.filename,
                relativePath: entry.relativePath,
                targetFileId: prevRecord?.targetFileId,
                targetWebUrl: prevRecord?.targetWebUrl,
                filesize: entry.item.filesize,
                timemodified: entry.item.timemodified,
                mimetype: entry.item.mimetype,
                status: "pending",
                lastSyncedAt: prevRecord?.lastSyncedAt,
                lastError: prevRecord?.lastError,
                retryCount: prevRecord?.retryCount ?? 0,
                userDeletedLocally: false,
            };
            await store.putRecord(pendingRecord);

            let lastProgressHeartbeat = nowFn();
            try {
                const saveResult = await adapter.saveFile({
                    item: entry.item,
                    relativePath: entry.relativePath,
                    conflictAction: settings.conflictAction,
                    authMode: settings.downloadAuthMode,
                    onProgress: () => {
                        const t = nowFn();
                        if (t - lastProgressHeartbeat >= PROGRESS_HEARTBEAT_MIN_INTERVAL_MS) {
                            lastProgressHeartbeat = t;
                            void heartbeat();
                        }
                    },
                });

                const syncedRecord: TargetSyncRecord = {
                    ...pendingRecord,
                    targetFileId: saveResult.targetFileId,
                    targetWebUrl: saveResult.targetWebUrl,
                    status: "synced",
                    lastSyncedAt: nowFn(),
                    lastError: undefined,
                    retryCount: 0,
                    userDeletedLocally: false,
                };
                await store.putRecord(syncedRecord);
                state.completedFiles++;
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                if (isAuthError(error)) {
                    const failedRecord: TargetSyncRecord = {
                        ...pendingRecord,
                        status: "failed",
                        lastError: errorMessage,
                        retryCount: (prevRecord?.retryCount ?? 0) + 1,
                    };
                    await store.putRecord(failedRecord);
                    state.failedFiles++;
                    return await finishWithStatus("auth_required", errorMessage);
                }

                const failedRecord: TargetSyncRecord = {
                    ...pendingRecord,
                    status: "failed",
                    lastError: errorMessage,
                    retryCount: (prevRecord?.retryCount ?? 0) + 1,
                };
                await store.putRecord(failedRecord);
                state.failedFiles++;
                lastFileError = errorMessage;
            }

            await heartbeat();
        }

        if (state.failedFiles > 0 || courseErrors > 0) {
            return await finishWithStatus("partial_failure", lastFileError ?? lastCourseError);
        }

        return await finishWithStatus("succeeded");
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (isAuthError(error)) {
            return await finishWithStatus("auth_required", message);
        }
        return await finishWithStatus("partial_failure", message);
    } finally {
        if (inFlightSyncJob?.jobId === jobId) {
            inFlightSyncJob = null;
        }
        if (activeCancelJobId === jobId) {
            activeCancelJobId = null;
        }
        if (lockAcquired) {
            await releaseSyncLock(jobId);
        }
    }
}

/**
 * 同期済みファイル記録の一覧を取得する。
 *
 * @param courseId - 指定時はそのコースのみ
 * @returns TargetSyncRecord 配列
 */
export async function getMaterialSyncRecords(courseId?: number): Promise<TargetSyncRecord[]> {
    const store = new IndexedDbSyncRecordStore();
    if (courseId !== undefined) {
        return await store.getRecordsByCourse(courseId, "local_downloads");
    }
    return await store.getAllRecords("local_downloads");
}
