import { resolveWebServiceToken } from "@/common/api/moodle/mobileAPI";
import { sanitizePathSegment } from "./path-sanitizer";
import { getMaterialSyncSettings } from "./settings";
import { LocalDownloadsAdapter, buildCookieDownloadUrl } from "./targets/LocalDownloadsAdapter";
import { RemoteMaterialItem } from "./types";

export type DiagnosticTokenResult = {
    ok: boolean;
    tokenLength?: number;
    cachedInStorageLocal: boolean;
    error?: string;
};

export type DiagnosticDownloadResult = {
    authMode: "cookie_only" | "blob_only";
    ok: boolean;
    relativePath: string;
    cookieUrlPreview: string;
    downloadId?: number | string;
    usedAuthMethod?: "cookie" | "blob";
    recordedDownloadUrl?: string;
    recordedFinalUrl?: string;
    tokenExposedInDownloadUrl?: boolean;
    error?: string;
};

/**
 * トークン取得の実機診断（トークンの内容は一切返さず、長さと保存状態のみ返す）。
 */
export async function diagnoseWebServiceToken(): Promise<DiagnosticTokenResult> {
    try {
        const token = await resolveWebServiceToken();
        const stored = (await browser.storage.local.get("moodle_ws_token_cache")).moodle_ws_token_cache as
            | { token?: string }
            | undefined;
        return {
            ok: true,
            tokenLength: token.length,
            cachedInStorageLocal: Boolean(stored?.token),
        };
    } catch (error) {
        return {
            ok: false,
            cachedInStorageLocal: false,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

/**
 * 1 ファイルを Cookie 経由または Blob 経由でテストダウンロードし、ダウンロード履歴にトークンが露出していないか確認する。
 *
 * @param params - テスト対象ファイルのパラメータ
 * @param params.fileurl - ダウンロード元の fileurl
 * @param params.filename - 保存するファイル名
 * @param params.authMode - "cookie_only" または "blob_only"
 * @returns 診断結果
 */
export async function diagnoseSingleFileDownload(params: {
    fileurl: string;
    filename: string;
    authMode: "cookie_only" | "blob_only";
}): Promise<DiagnosticDownloadResult> {
    const settings = await getMaterialSyncSettings();
    const safeFilename = sanitizePathSegment(params.filename || "diagnostic-sample.bin", 60, true);
    const relativePath = `${settings.baseDir}/_diagnostics/${params.authMode}_${safeFilename}`;
    const cookieUrlPreview = buildCookieDownloadUrl(params.fileurl);

    const dummyItem: RemoteMaterialItem = {
        itemKey: `diag:0:course_content:${safeFilename}`,
        courseId: 0,
        courseName: "Diagnostics",
        sectionNumber: 0,
        sectionName: "Diagnostics",
        moduleId: 0,
        moduleName: "resource",
        activityTitle: "Diagnostic Test",
        sourceType: "course_content",
        filename: safeFilename,
        filepath: "/",
        fileurl: params.fileurl,
        filesize: 0,
        timemodified: Math.floor(Date.now() / 1000),
    };

    const adapter = new LocalDownloadsAdapter();
    try {
        const result = await adapter.saveFile({
            item: dummyItem,
            relativePath,
            conflictAction: "uniquify",
            authMode: params.authMode,
        });

        let recordedDownloadUrl: string | undefined;
        let recordedFinalUrl: string | undefined;
        if (typeof result.targetFileId === "number") {
            const items = await browser.downloads.search({ id: result.targetFileId });
            const item = items[0] as (browser.downloads.DownloadItem & { finalUrl?: string }) | undefined;
            recordedDownloadUrl = item?.url;
            recordedFinalUrl = item?.finalUrl;
        }

        const tokenExposedInDownloadUrl =
            /[?&](ws)?token=/i.test(recordedDownloadUrl ?? "") || /[?&](ws)?token=/i.test(recordedFinalUrl ?? "");

        return {
            authMode: params.authMode,
            ok: true,
            relativePath,
            cookieUrlPreview,
            downloadId: result.targetFileId,
            usedAuthMethod: result.usedAuthMethod,
            recordedDownloadUrl,
            recordedFinalUrl,
            tokenExposedInDownloadUrl,
        };
    } catch (error) {
        return {
            authMode: params.authMode,
            ok: false,
            relativePath,
            cookieUrlPreview,
            error: error instanceof Error ? error.message : String(error),
        };
    }
}
