import { resolveMaterialPaths, splitFilenameExtension } from "./path-sanitizer";
import { normalizeExcludedExtensions } from "./settings";
import { MaterialSyncSettings, RemoteMaterialItem, TargetSyncRecord } from "./types";

export type DiffAction = "download" | "skip";

export type DiffReason =
    | "new"
    | "updated"
    | "retry"
    | "force_redownload"
    | "unchanged"
    | "user_deleted_locally"
    | "exceeds_max_size"
    | "excluded_extension";

export type DiffPlanEntry = {
    item: RemoteMaterialItem;
    relativePath: string;
    action: DiffAction;
    reason: DiffReason;
    existingRecord?: TargetSyncRecord;
};

export type DiffPlan = {
    entries: DiffPlanEntry[];
    toDownload: DiffPlanEntry[];
    toSkip: DiffPlanEntry[];
};

export type DiffPlannerOptions = {
    force?: boolean;
    retryFailedOnly?: boolean;
    locallyDeletedItemKeys?: Set<string>;
    courseNameOverrides?: Readonly<Partial<Record<string, string>>>;
};

/**
 * ファイル名が除外拡張子リストに一致するかを判定する。
 *
 * @param filename - ファイル名
 * @param excludedExtensionsSet - 小文字・先頭ドット付き除外拡張子セット
 * @returns 除外対象ならtrue
 */
function isExcludedExtension(filename: string, excludedExtensionsSet: Set<string>): boolean {
    if (excludedExtensionsSet.size === 0) return false;
    const { ext } = splitFilenameExtension(filename);
    if (!ext) return false;
    return excludedExtensionsSet.has(ext.toLowerCase());
}

/**
 * リモート資料一覧と既存の同期記録を比較し、ダウンロード対象・スキップ対象を判定する純粋関数。
 *
 * @param remoteItems - 取得したリモート資料配列
 * @param existingRecordsByItemKey - 既存の TargetSyncRecord マップ（キー: itemKey）
 * @param settings - 保存先・フィルタ設定
 * @param options - 強制再取得・失敗のみ再試行・ローカル削除済み集合など
 * @returns 差分計画
 */
export function planMaterialSyncDiff(
    remoteItems: RemoteMaterialItem[],
    existingRecordsByItemKey: ReadonlyMap<string, TargetSyncRecord>,
    settings: Pick<MaterialSyncSettings, "baseDir" | "pathTemplate" | "maxFileSizeBytes" | "excludedExtensions">,
    options: DiffPlannerOptions = {}
): DiffPlan {
    const resolvedPaths = resolveMaterialPaths(remoteItems, {
        baseDir: settings.baseDir,
        pathTemplate: settings.pathTemplate,
        courseNameOverrides: options.courseNameOverrides,
    });

    const excludedSet = new Set(normalizeExcludedExtensions(settings.excludedExtensions));
    const entries: DiffPlanEntry[] = [];
    const toDownload: DiffPlanEntry[] = [];
    const toSkip: DiffPlanEntry[] = [];

    for (const item of remoteItems) {
        const relativePath = resolvedPaths.get(item.itemKey) ?? item.filename;
        const existingRecord = existingRecordsByItemKey.get(item.itemKey);

        let entry: DiffPlanEntry;

        if (item.filesize > settings.maxFileSizeBytes) {
            entry = { item, relativePath, action: "skip", reason: "exceeds_max_size", existingRecord };
        } else if (isExcludedExtension(item.filename, excludedSet)) {
            entry = { item, relativePath, action: "skip", reason: "excluded_extension", existingRecord };
        } else if (options.retryFailedOnly) {
            if (existingRecord?.status === "failed") {
                entry = { item, relativePath, action: "download", reason: "retry", existingRecord };
            } else {
                entry = { item, relativePath, action: "skip", reason: "unchanged", existingRecord };
            }
        } else if (!existingRecord) {
            entry = { item, relativePath, action: "download", reason: "new" };
        } else if (existingRecord.status === "failed" || existingRecord.status === "pending") {
            entry = { item, relativePath, action: "download", reason: "retry", existingRecord };
        } else {
            // existingRecord.status === "synced"
            const isLocallyDeleted =
                options.locallyDeletedItemKeys?.has(item.itemKey) === true ||
                existingRecord.userDeletedLocally === true;

            if (isLocallyDeleted) {
                if (options.force) {
                    entry = { item, relativePath, action: "download", reason: "force_redownload", existingRecord };
                } else {
                    entry = { item, relativePath, action: "skip", reason: "user_deleted_locally", existingRecord };
                }
            } else if (
                existingRecord.timemodified !== item.timemodified ||
                existingRecord.filesize !== item.filesize
            ) {
                entry = { item, relativePath, action: "download", reason: "updated", existingRecord };
            } else if (options.force) {
                entry = { item, relativePath, action: "download", reason: "force_redownload", existingRecord };
            } else {
                entry = { item, relativePath, action: "skip", reason: "unchanged", existingRecord };
            }
        }

        entries.push(entry);
        if (entry.action === "download") {
            toDownload.push(entry);
        } else {
            toSkip.push(entry);
        }
    }

    return { entries, toDownload, toSkip };
}
