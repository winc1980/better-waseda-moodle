import { clearWebServiceTokenCache, resolveWebServiceToken } from "@/common/api/moodle/mobileAPI";
import { sleep } from "@/common/util/sleep";
import { synchronized } from "@/common/util/synchronized";
import { DownloadConflictAction, TargetSyncRecord } from "../types";
import { SyncTargetAdapter, TargetSaveRequest, TargetSaveResult } from "./SyncTargetAdapter";

const BLOB_DOWNLOADER_OFFSCREEN_PATH = "material-sync/offscreen/blob-downloader.html";
const DEFAULT_RETRY_DELAYS_MS = [2000, 5000];
export const DEFAULT_DOWNLOAD_INACTIVITY_TIMEOUT_MS = 60 * 1000;
const TRUSTED_MOODLE_HOST = "wsdmoodle.waseda.jp";

const TRANSIENT_DOWNLOAD_ERRORS = new Set([
    "NETWORK_FAILED",
    "NETWORK_TIMEOUT",
    "NETWORK_DISCONNECTED",
    "NETWORK_SERVER_DOWN",
    "SERVER_UNREACHABLE",
    "CRASH",
]);

const COOKIE_AUTH_FAILURE_ERRORS = new Set([
    "SERVER_FORBIDDEN",
    "SERVER_UNAUTHORIZED",
    "SERVER_BAD_CONTENT",
    "SERVER_FAILED",
]);

export class CookieDownloadAuthError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CookieDownloadAuthError";
    }
}

export class DownloadInterruptedError extends Error {
    constructor(public readonly reason: string, message?: string) {
        super(message ?? `Download interrupted: ${reason}`);
        this.name = "DownloadInterruptedError";
    }
}

/**
 * Cookie認証用ダウンロードURLを構築する。
 * `/webservice/pluginfile.php/` を `/pluginfile.php/` に変換し、`forcedownload=1` を付与する。
 * `wstoken` / `token` は必ず除去する。
 *
 * @param fileurl - Moodle API から取得した fileurl
 * @returns トークンを含まない Cookie ダウンロード用 URL
 */
export function buildCookieDownloadUrl(fileurl: string): string {
    const url = new URL(fileurl);
    url.searchParams.delete("token");
    url.searchParams.delete("wstoken");
    if (url.pathname.includes("/webservice/pluginfile.php/")) {
        url.pathname = url.pathname.replace("/webservice/pluginfile.php/", "/pluginfile.php/");
    }
    url.searchParams.set("forcedownload", "1");
    return url.toString();
}

/**
 * Blob フォールバックのメモリ内 fetch 専用 URL を構築する。
 * この URL は `browser.downloads.download()` には絶対に渡さず、fetch() のみに使用する。
 * トークン漏洩防止のため `https://wsdmoodle.waseda.jp` 以外は拒否する。
 *
 * @param fileurl - Moodle の fileurl
 * @param token - Web Service トークン
 * @returns トークン付き fetch URL
 */
export function buildWebServiceTokenFetchUrl(fileurl: string, token: string): string {
    const url = new URL(fileurl);
    if (url.protocol !== "https:" || url.hostname !== TRUSTED_MOODLE_HOST) {
        throw new Error(`Refusing to attach token to untrusted URL: ${url.origin}`);
    }
    url.searchParams.delete("wstoken");
    if (!url.pathname.includes("/webservice/pluginfile.php/") && url.pathname.includes("/pluginfile.php/")) {
        url.pathname = url.pathname.replace("/pluginfile.php/", "/webservice/pluginfile.php/");
    }
    url.searchParams.set("token", token);
    return url.toString();
}

/**
 * URL がログインページへのリダイレクトかどうかを判定する。
 *
 * @param url - 判定対象のURL
 * @returns ログインページなら true
 */
export function isLoginRedirectUrl(url: string | undefined): boolean {
    if (!url) return false;
    return (
        url.startsWith("https://wsdmoodle.waseda.jp/login/") ||
        url.startsWith("https://login.microsoftonline.com/") ||
        url.startsWith("https://iaidp.ia.waseda.jp/")
    );
}

/**
 * 対象資料が HTML ファイルとして期待されるかを判定する。
 *
 * @param filename - ファイル名
 * @param mimetype - MIME タイプ
 * @returns HTML ファイルなら true
 */
function isExpectedHtmlMaterial(filename: string, mimetype?: string): boolean {
    if (mimetype && mimetype.toLowerCase().includes("text/html")) {
        return true;
    }
    const lower = filename.toLowerCase();
    return lower.endsWith(".html") || lower.endsWith(".htm");
}

/**
 * Cookie ダウンロードの事前検証を行い、セッション切れによるログイン HTML の上書きを防止する。
 * HEAD で確認し、405 の場合は AbortController 付き GET でヘッダのみ検証する。
 *
 * @param cookieUrl - 検証する Cookie ダウンロード URL
 * @param filename - 対象ファイル名
 * @param mimetype - 期待される MIME タイプ
 */
export async function preflightCookieDownload(
    cookieUrl: string,
    filename: string,
    mimetype?: string
): Promise<void> {
    if (typeof fetch !== "function") {
        return;
    }

    let response = await fetch(cookieUrl, {
        method: "HEAD",
        credentials: "include",
        redirect: "follow",
    });

    if (response.status === 405) {
        const controller = new AbortController();
        try {
            response = await fetch(cookieUrl, {
                method: "GET",
                credentials: "include",
                redirect: "follow",
                signal: controller.signal,
            });
        } finally {
            controller.abort();
        }
    }

    if (isLoginRedirectUrl(response.url)) {
        throw new CookieDownloadAuthError("Cookie preflight redirected to login page");
    }

    if (response.status === 401 || response.status === 403) {
        throw new CookieDownloadAuthError(`Cookie preflight rejected (HTTP ${response.status})`);
    }

    const contentType = response.headers?.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/html") && !isExpectedHtmlMaterial(filename, mimetype)) {
        throw new CookieDownloadAuthError("Cookie preflight returned text/html instead of material file");
    }
}

/**
 * リトライ対象の一時的なダウンロードエラーかどうかを判定する。
 *
 * @param reason - browser.downloads の中断理由
 * @returns 一時エラーなら true
 */
export function isTransientDownloadError(reason: string | undefined): boolean {
    return !!reason && TRANSIENT_DOWNLOAD_ERRORS.has(reason);
}

type DownloadWaiter = {
    resolve: (result: { state: "complete" } | { state: "interrupted"; error: string }) => void;
    resetTimer: () => void;
    clearTimer: () => void;
    onProgress?: () => void;
};

const downloadWaiters = new Map<number, DownloadWaiter>();
let downloadsListenerRegistered = false;

/**
 * `browser.downloads.onChanged` リスナーを同期的に登録する（MV3対応）。
 */
export function registerDownloadsChangedListener(): void {
    if (downloadsListenerRegistered) return;
    if (typeof browser === "undefined" || !browser.downloads?.onChanged) return;
    downloadsListenerRegistered = true;

    browser.downloads.onChanged.addListener((delta) => {
        const waiter = downloadWaiters.get(delta.id);
        if (!waiter) return;

        if (delta.state?.current === "complete") {
            waiter.clearTimer();
            downloadWaiters.delete(delta.id);
            waiter.resolve({ state: "complete" });
        } else if (delta.state?.current === "interrupted") {
            waiter.clearTimer();
            downloadWaiters.delete(delta.id);
            waiter.resolve({
                state: "interrupted",
                error: delta.error?.current ?? "UNKNOWN_ERROR",
            });
        } else {
            // 進行中の更新イベントで無活動タイマーをリセットする
            waiter.resetTimer();
            waiter.onProgress?.();
        }
    });
}

/**
 * テスト用にリスナー登録状態と待機マップをリセットする。
 */
export function resetDownloadsListenerForTest(): void {
    for (const waiter of downloadWaiters.values()) {
        waiter.clearTimer();
    }
    downloadsListenerRegistered = false;
    downloadWaiters.clear();
}

/**
 * 開始済みダウンロードの完了または中断を無活動タイムアウト付きで待機する。
 *
 * @param downloadId - browser.downloads.download の戻り値 ID
 * @param inactivityTimeoutMs - 無活動タイムアウト（ミリ秒）
 * @param onProgress - 進行更新時のコールバック
 * @returns 完了または中断結果
 */
function waitForDownloadCompletion(
    downloadId: number,
    inactivityTimeoutMs: number,
    onProgress?: () => void
): Promise<{ state: "complete" } | { state: "interrupted"; error: string }> {
    registerDownloadsChangedListener();

    return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | null = null;

        const clearTimer = (): void => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        };

        const settle = (result: { state: "complete" } | { state: "interrupted"; error: string }): void => {
            if (!downloadWaiters.has(downloadId)) return;
            clearTimer();
            downloadWaiters.delete(downloadId);
            resolve(result);
        };

        const resetTimer = (): void => {
            clearTimer();
            if (inactivityTimeoutMs > 0 && Number.isFinite(inactivityTimeoutMs)) {
                timer = setTimeout(() => {
                    if (typeof browser.downloads.cancel === "function") {
                        void browser.downloads.cancel(downloadId).catch(() => undefined);
                    }
                    settle({ state: "interrupted", error: "DOWNLOAD_TIMEOUT" });
                }, inactivityTimeoutMs);
            }
        };

        downloadWaiters.set(downloadId, { resolve, resetTimer, clearTimer, onProgress });
        resetTimer();

        // リスナー登録前にすでに完了・中断している場合のレース対策
        void browser.downloads
            .search({ id: downloadId })
            .then((items) => {
                const item = items[0];
                if (!item || !downloadWaiters.has(downloadId)) return;
                if (item.state === "complete") {
                    settle({ state: "complete" });
                } else if (item.state === "interrupted") {
                    settle({ state: "interrupted", error: item.error ?? "UNKNOWN_ERROR" });
                }
            })
            .catch(() => {
                // search 失敗時は onChanged / タイムアウトを待つ
            });
    });
}

/**
 * Offscreen ドキュメント経由でトークン付き fetch → Blob URL を生成し、ダウンロード完了後に解放する（Chrome MV3）。
 */
const downloadViaChromeOffscreenBlob = synchronized(
    async (
        tokenFetchUrl: string,
        filename: string,
        conflictAction: DownloadConflictAction,
        executeDownload: (url: string, filename: string, conflictAction: DownloadConflictAction) => Promise<number>
    ): Promise<number> => {
        const offscreenUrl = chrome.runtime.getURL(BLOB_DOWNLOADER_OFFSCREEN_PATH);
        const contextType = (chrome.runtime.ContextType?.OFFSCREEN_DOCUMENT ??
            "OFFSCREEN_DOCUMENT") as chrome.runtime.ContextType;

        const existingContexts =
            typeof chrome.runtime.getContexts === "function"
                ? await chrome.runtime.getContexts({ contextTypes: [contextType] })
                : [];

        const hasSameDoc = existingContexts.some((ctx) => ctx.documentUrl === offscreenUrl);
        if (!hasSameDoc) {
            if (existingContexts.length > 0) {
                await chrome.offscreen.closeDocument();
            }
            await chrome.offscreen.createDocument({
                url: offscreenUrl,
                justification: "Download Moodle material via authenticated Blob URL without exposing wstoken",
                reasons: [chrome.offscreen.Reason.BLOBS],
            });
        }

        let createdBlobUrl: string | null = null;
        try {
            const response = (await chrome.runtime.sendMessage({
                type: "bwm-material-sync-fetch-blob",
                url: tokenFetchUrl,
            })) as { ok: true; blobUrl: string; size: number; contentType: string } | { ok: false; error: string };

            if (!response || !response.ok) {
                throw new Error(response?.error ?? "Failed to fetch blob in offscreen document");
            }
            if (!response.blobUrl.startsWith("blob:")) {
                throw new Error("Invalid blob URL returned from offscreen document");
            }

            createdBlobUrl = response.blobUrl;
            return await executeDownload(createdBlobUrl, filename, conflictAction);
        } finally {
            if (createdBlobUrl) {
                try {
                    await chrome.runtime.sendMessage({
                        type: "bwm-material-sync-revoke-blob",
                        blobUrl: createdBlobUrl,
                    });
                } catch {
                    // ignore cleanup failure
                }
            }
            try {
                await chrome.offscreen.closeDocument();
            } catch {
                // ignore if already closed
            }
        }
    }
);

/**
 * Background 内で直接 fetch → Blob URL → download → revokeObjectURL を実行する（Firefox 等）。
 *
 * @param tokenFetchUrl - メモリ内 fetch 専用のトークン付き URL
 * @param filename - Downloads 配下の相対パス
 * @param conflictAction - 競合時の挙動
 * @param executeDownload - ダウンロード実行関数
 * @returns downloadId
 */
async function downloadViaBackgroundBlob(
    tokenFetchUrl: string,
    filename: string,
    conflictAction: DownloadConflictAction,
    executeDownload: (url: string, filename: string, conflictAction: DownloadConflictAction) => Promise<number>
): Promise<number> {
    const response = await fetch(tokenFetchUrl, { credentials: "omit" });
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
    }
    if (isLoginRedirectUrl(response.url)) {
        throw new Error("Redirected to login page during blob fetch");
    }

    const blob = await response.blob();
    const blobUrl = URL.createObjectURL(blob);
    if (!blobUrl.startsWith("blob:")) {
        throw new Error("Expected blob: URL");
    }

    try {
        return await executeDownload(blobUrl, filename, conflictAction);
    } finally {
        URL.revokeObjectURL(blobUrl);
    }
}

export type LocalDownloadsAdapterDeps = {
    retryDelaysMs?: number[];
    inactivityTimeoutMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    getTokenFn?: (forceRefresh?: boolean) => Promise<string>;
    clearTokenFn?: () => Promise<void>;
    preflightCookieFn?: (cookieUrl: string, filename: string, mimetype?: string) => Promise<void>;
    useOffscreenBlob?: boolean;
};

/**
 * `browser.downloads` を使って Downloads 配下に資料を保存する SyncTargetAdapter。
 * ダウンロード URL に `wstoken` を絶対に載せず、Cookie 経由を第一選択、Blob URL をフォールバックとする。
 */
export class LocalDownloadsAdapter implements SyncTargetAdapter {
    readonly targetId = "local_downloads" as const;

    private readonly retryDelaysMs: number[];
    private readonly inactivityTimeoutMs: number;
    private readonly sleepFn: (ms: number) => Promise<void>;
    private readonly getTokenFn: (forceRefresh?: boolean) => Promise<string>;
    private readonly clearTokenFn: () => Promise<void>;
    private readonly preflightCookieFn: (cookieUrl: string, filename: string, mimetype?: string) => Promise<void>;
    private readonly useOffscreenBlobOverride?: boolean;

    constructor(deps: LocalDownloadsAdapterDeps = {}) {
        this.retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
        this.inactivityTimeoutMs = deps.inactivityTimeoutMs ?? DEFAULT_DOWNLOAD_INACTIVITY_TIMEOUT_MS;
        this.sleepFn = deps.sleepFn ?? sleep;
        this.getTokenFn = deps.getTokenFn ?? ((forceRefresh) => resolveWebServiceToken(forceRefresh));
        this.clearTokenFn = deps.clearTokenFn ?? clearWebServiceTokenCache;
        this.preflightCookieFn = deps.preflightCookieFn ?? preflightCookieDownload;
        this.useOffscreenBlobOverride = deps.useOffscreenBlob;
    }

    private shouldUseOffscreenBlob(): boolean {
        if (this.useOffscreenBlobOverride !== undefined) {
            return this.useOffscreenBlobOverride;
        }
        return (
            process.env.VENDOR !== "firefox" &&
            typeof chrome !== "undefined" &&
            typeof chrome.offscreen?.createDocument === "function"
        );
    }

    async isLocallyDeleted(record: TargetSyncRecord): Promise<boolean> {
        if (record.targetFileId === undefined) {
            return false;
        }
        const numericId = Number(record.targetFileId);
        if (!Number.isInteger(numericId)) {
            return false;
        }
        try {
            const items = await browser.downloads.search({ id: numericId });
            if (items.length > 0 && items[0].exists === false) {
                return true;
            }
        } catch {
            // 検索不能な場合は削除扱いしない
        }
        return false;
    }

    private async runDownloadWithRetry(
        url: string,
        filename: string,
        conflictAction: DownloadConflictAction,
        onProgress?: () => void
    ): Promise<number> {
        // 防御的ガード: downloads API にトークン付き URL が渡ることを絶対禁止
        if (/[?&](ws)?token=/i.test(url)) {
            throw new Error("Refusing to pass token-bearing URL to browser.downloads.download");
        }

        let attempt = 0;
        for (;;) {
            const downloadId = await browser.downloads.download({
                url,
                filename,
                conflictAction,
                saveAs: false,
            });

            const outcome = await waitForDownloadCompletion(downloadId, this.inactivityTimeoutMs, onProgress);
            if (outcome.state === "complete") {
                return downloadId;
            }

            if (isTransientDownloadError(outcome.error) && attempt < this.retryDelaysMs.length) {
                await this.sleepFn(this.retryDelaysMs[attempt]);
                attempt++;
                continue;
            }

            throw new DownloadInterruptedError(outcome.error);
        }
    }

    private async tryCookieDownload(request: TargetSaveRequest): Promise<TargetSaveResult> {
        const cookieUrl = buildCookieDownloadUrl(request.item.fileurl);

        // overwrite 時にログイン HTML で既存ファイルを破壊しないよう、事前に HEAD/ヘッダ検証でログイン遷移・403を検出する
        await this.preflightCookieFn(cookieUrl, request.item.filename, request.item.mimetype);

        let downloadId: number;
        try {
            downloadId = await this.runDownloadWithRetry(
                cookieUrl,
                request.relativePath,
                request.conflictAction,
                request.onProgress
            );
        } catch (error) {
            if (error instanceof DownloadInterruptedError && COOKIE_AUTH_FAILURE_ERRORS.has(error.reason)) {
                throw new CookieDownloadAuthError(`Cookie download rejected (${error.reason})`);
            }
            throw error;
        }

        // 多重防御: プリフライト後にセッションが切れてログインページへ遷移していた場合を検出
        try {
            const items = await browser.downloads.search({ id: downloadId });
            const item = items[0] as (browser.downloads.DownloadItem & { finalUrl?: string }) | undefined;
            const finalUrl = item?.finalUrl ?? item?.url;
            if (isLoginRedirectUrl(finalUrl)) {
                try {
                    await browser.downloads.removeFile(downloadId);
                } catch {
                    // ignore
                }
                try {
                    await browser.downloads.erase({ id: downloadId });
                } catch {
                    // ignore
                }
                throw new CookieDownloadAuthError("Cookie download redirected to login page");
            }
        } catch (error) {
            if (error instanceof CookieDownloadAuthError) {
                throw error;
            }
        }

        return {
            targetFileId: downloadId,
            targetWebUrl: cookieUrl,
            usedAuthMethod: "cookie",
        };
    }

    private async tryBlobDownload(request: TargetSaveRequest): Promise<TargetSaveResult> {
        const executeDownload = (url: string, filename: string, conflictAction: DownloadConflictAction) =>
            this.runDownloadWithRetry(url, filename, conflictAction, request.onProgress);

        const attemptBlob = async (token: string): Promise<number> => {
            const tokenFetchUrl = buildWebServiceTokenFetchUrl(request.item.fileurl, token);
            if (this.shouldUseOffscreenBlob()) {
                return await downloadViaChromeOffscreenBlob(
                    tokenFetchUrl,
                    request.relativePath,
                    request.conflictAction,
                    executeDownload
                );
            }
            return await downloadViaBackgroundBlob(
                tokenFetchUrl,
                request.relativePath,
                request.conflictAction,
                executeDownload
            );
        };

        const token = await this.getTokenFn(false);
        try {
            const downloadId = await attemptBlob(token);
            return {
                targetFileId: downloadId,
                usedAuthMethod: "blob",
            };
        } catch (firstError) {
            const msg = firstError instanceof Error ? firstError.message : String(firstError);
            if (/HTTP (401|403)|invalidtoken|Redirected to login/i.test(msg)) {
                await this.clearTokenFn();
                const refreshed = await this.getTokenFn(true);
                const downloadId = await attemptBlob(refreshed);
                return {
                    targetFileId: downloadId,
                    usedAuthMethod: "blob",
                };
            }
            throw firstError;
        }
    }

    async saveFile(request: TargetSaveRequest): Promise<TargetSaveResult> {
        if (request.authMode === "blob_only") {
            return this.tryBlobDownload(request);
        }

        try {
            return await this.tryCookieDownload(request);
        } catch (error) {
            if (request.authMode === "cookie_first" && error instanceof CookieDownloadAuthError) {
                return this.tryBlobDownload(request);
            }
            throw error;
        }
    }
}
