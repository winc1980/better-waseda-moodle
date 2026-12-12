export const MATERIAL_SYNC_STATE_KEY = "material_sync_state";
export const MATERIAL_SYNC_LOCK_KEY = "material_sync_lock";

export type SyncTargetId = "local_downloads" | "google_drive" | (string & Record<never, never>);

export type MaterialSourceType = "course_content" | "assign_intro";

export type RemoteMaterialItem = {
    /** `${courseId}:${moduleId}:${sourceType}:${normalizedSubpath}${filename}` */
    itemKey: string;
    courseId: number;
    courseName: string;
    courseYear?: number;
    sectionNumber: number;
    sectionName: string;
    moduleId: number;
    moduleInstanceId?: number;
    moduleName: string;
    activityTitle: string;
    sourceType: MaterialSourceType;
    filename: string;
    filepath: string;
    /** トークンを含まない元URL */
    fileurl: string;
    filesize: number;
    /** Unix timestamp (秒) */
    timemodified: number;
    mimetype?: string;
};

export type TargetSyncRecordStatus = "pending" | "synced" | "failed";

export type TargetSyncRecord = {
    /** `${targetId}:${itemKey}` */
    recordKey: string;
    targetId: SyncTargetId;
    itemKey: string;
    courseId: number;
    moduleId: number;
    moduleInstanceId?: number;
    sourceType: MaterialSourceType;
    filename: string;
    relativePath: string;
    /** LocalDownloadsの場合はdownloadId */
    targetFileId?: number | string;
    targetWebUrl?: string;
    filesize: number;
    timemodified: number;
    mimetype?: string;
    status: TargetSyncRecordStatus;
    lastSyncedAt?: number;
    lastError?: string;
    retryCount: number;
    userDeletedLocally?: boolean;
};

export type SyncTrigger = "manual" | "startup" | "periodic" | "retry_failed";

export type SyncJobStatus =
    | "idle"
    | "running"
    | "succeeded"
    | "partial_failure"
    | "auth_required"
    | "cancelled"
    | "interrupted";

export type SyncJobPhase =
    | "idle"
    | "fetching_courses"
    | "fetching_materials"
    | "planning"
    | "downloading"
    | "completed";

export type SyncJobState = {
    jobId: string;
    trigger: SyncTrigger;
    status: SyncJobStatus;
    phase: SyncJobPhase;
    startedAt: number;
    updatedAt: number;
    finishedAt?: number;
    cancelRequested: boolean;
    totalCourses: number;
    completedCourses: number;
    totalFiles: number;
    completedFiles: number;
    skippedFiles: number;
    failedFiles: number;
    currentCourseName?: string;
    currentFileName?: string;
    errorMessage?: string;
};

export type PathTemplate = "course_flat" | "course_section" | "year_course_section";

export type DownloadConflictAction = "overwrite" | "uniquify";

export type DownloadAuthMode = "cookie_first" | "blob_only" | "cookie_only";

export type MaterialSyncSettings = {
    baseDir: string;
    pathTemplate: PathTemplate;
    conflictAction: DownloadConflictAction;
    /** null の場合は現在年度・学期の非表示でないコースを対象とする */
    targetCourseIds: number[] | null;
    maxFileSizeBytes: number;
    excludedExtensions: string[];
    downloadAuthMode: DownloadAuthMode;
};

export type StartMaterialSyncOptions = {
    courseIds?: number[];
    force?: boolean;
    retryFailedOnly?: boolean;
    trigger?: SyncTrigger;
};

export type SyncLock = {
    jobId: string;
    acquiredAt: number;
    expiresAt: number;
};

/**
 * TargetSyncRecordの主キーを生成する。
 *
 * @param targetId - 同期先ターゲットID
 * @param itemKey - リモート資料の一意キー
 * @returns 主キー
 */
export function makeRecordKey(targetId: SyncTargetId, itemKey: string): string {
    return `${targetId}:${itemKey}`;
}
