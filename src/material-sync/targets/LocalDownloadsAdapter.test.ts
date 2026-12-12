import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/common/util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

import {
    CookieDownloadAuthError,
    LocalDownloadsAdapter,
    buildCookieDownloadUrl,
    buildWebServiceTokenFetchUrl,
    preflightCookieDownload,
    resetDownloadsListenerForTest,
} from "./LocalDownloadsAdapter";
import { RemoteMaterialItem } from "../types";

const makeItem = (overrides: Partial<RemoteMaterialItem> = {}): RemoteMaterialItem => ({
    itemKey: "101:2001:course_content:lecture.pdf",
    courseId: 101,
    courseName: "テスト科目",
    sectionNumber: 1,
    sectionName: "第1回",
    moduleId: 2001,
    moduleName: "resource",
    activityTitle: "講義資料",
    sourceType: "course_content",
    filename: "lecture.pdf",
    filepath: "/",
    fileurl: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/55/mod_resource/content/1/lecture.pdf",
    filesize: 1024,
    timemodified: 1700000000,
    mimetype: "application/pdf",
    ...overrides,
});

describe("LocalDownloadsAdapter", () => {
    let onChangedListeners: ((delta: {
        id: number;
        state?: { current?: string };
        error?: { current?: string };
        bytesReceived?: { current?: number };
    }) => void)[];
    let downloadMock: ReturnType<typeof vi.fn>;
    let searchMock: ReturnType<typeof vi.fn>;
    let cancelMock: ReturnType<typeof vi.fn>;
    let removeFileMock: ReturnType<typeof vi.fn>;
    let eraseMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        resetDownloadsListenerForTest();
        onChangedListeners = [];
        downloadMock = vi.fn();
        searchMock = vi.fn().mockResolvedValue([]);
        cancelMock = vi.fn().mockResolvedValue(undefined);
        removeFileMock = vi.fn().mockResolvedValue(undefined);
        eraseMock = vi.fn().mockResolvedValue([]);

        vi.stubGlobal("browser", {
            downloads: {
                download: downloadMock,
                search: searchMock,
                cancel: cancelMock,
                removeFile: removeFileMock,
                erase: eraseMock,
                onChanged: {
                    addListener: vi.fn((fn) => {
                        onChangedListeners.push(fn);
                    }),
                },
            },
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("buildCookieDownloadUrl は /webservice/pluginfile.php/ を /pluginfile.php/ に変換し、forcedownload=1 を付与し、トークンを含めない", () => {
        const result = buildCookieDownloadUrl(
            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/123/mod_resource/content/1/slide.pdf?wstoken=SECRET1&token=SECRET2&foo=bar"
        );

        expect(result).toBe(
            "https://wsdmoodle.waseda.jp/pluginfile.php/123/mod_resource/content/1/slide.pdf?foo=bar&forcedownload=1"
        );
        expect(result).not.toContain("wstoken");
        expect(result).not.toContain("token=");
        expect(result).not.toContain("SECRET");
    });

    it("buildWebServiceTokenFetchUrl は https://wsdmoodle.waseda.jp 以外へのトークン付与を拒否する", () => {
        const okUrl = buildWebServiceTokenFetchUrl(
            "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf",
            "TOKEN_VAL"
        );
        expect(okUrl).toBe(
            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/55/mod_resource/content/1/lecture.pdf?token=TOKEN_VAL"
        );

        expect(() =>
            buildWebServiceTokenFetchUrl("http://wsdmoodle.waseda.jp/webservice/pluginfile.php/1/a.pdf", "TOKEN_VAL")
        ).toThrow("untrusted URL");
        expect(() =>
            buildWebServiceTokenFetchUrl("https://evil.example.com/webservice/pluginfile.php/1/a.pdf", "TOKEN_VAL")
        ).toThrow("untrusted URL");
        expect(() =>
            buildWebServiceTokenFetchUrl(
                "https://wsdmoodle.waseda.jp.evil.com/webservice/pluginfile.php/1/a.pdf",
                "TOKEN_VAL"
            )
        ).toThrow("untrusted URL");
    });

    it("Cookie 経由ダウンロードでトークン無し URL を渡し、complete 後に結果を返す", async () => {
        downloadMock.mockImplementation(() => {
            setTimeout(() => {
                onChangedListeners.forEach((fn) => fn({ id: 77, state: { current: "complete" } }));
            }, 0);
            return Promise.resolve(77);
        });
        searchMock.mockResolvedValue([
            {
                id: 77,
                state: "in_progress",
                finalUrl: "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf?forcedownload=1",
            },
        ]);

        const adapter = new LocalDownloadsAdapter({
            sleepFn: () => Promise.resolve(),
            preflightCookieFn: () => Promise.resolve(),
        });
        const result = await adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/lecture.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_first",
        });

        expect(result).toMatchObject({ targetFileId: 77, usedAuthMethod: "cookie" });
        const passedUrl = downloadMock.mock.calls[0][0].url as string;
        expect(passedUrl).toBe(
            "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf?forcedownload=1"
        );
        expect(passedUrl).not.toContain("wstoken");
        expect(passedUrl).not.toContain("token=");
    });

    it("overwrite 時でもプリフライトでログイン遷移を検出し、既存ファイルを上書きせず Blob へフォールバックする", async () => {
        const revokeSpy = vi.fn();
        const createObjectUrlSpy = vi.fn(() => "blob:moz-extension://test/uuid-preflight");
        vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createObjectUrlSpy, revokeObjectURL: revokeSpy }));

        const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.method === "HEAD") {
                return Promise.resolve({
                    ok: true,
                    status: 200,
                    url: "https://wsdmoodle.waseda.jp/login/index.php",
                    headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                url: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/55/mod_resource/content/1/lecture.pdf?token=SUPER_SECRET",
                blob: () => Promise.resolve(new Blob(["pdf-bytes"], { type: "application/pdf" })),
            });
        });
        vi.stubGlobal("fetch", fetchMock);

        downloadMock.mockImplementation(() => {
            setTimeout(() => {
                onChangedListeners.forEach((fn) => fn({ id: 99, state: { current: "complete" } }));
            }, 0);
            return Promise.resolve(99);
        });

        const adapter = new LocalDownloadsAdapter({
            sleepFn: () => Promise.resolve(),
            getTokenFn: () => Promise.resolve("SUPER_SECRET"),
            useOffscreenBlob: false,
        });

        const result = await adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/lecture.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_first",
        });

        // Cookie URL では browser.downloads.download が一度も呼ばれない（既存ファイルを破壊しない）
        expect(downloadMock).toHaveBeenCalledTimes(1);
        expect((downloadMock.mock.calls[0][0].url as string).startsWith("blob:")).toBe(true);
        expect(result).toMatchObject({ targetFileId: 99, usedAuthMethod: "blob" });
        expect(revokeSpy).toHaveBeenCalledWith("blob:moz-extension://test/uuid-preflight");
    });

    it("preflightCookieDownload は HEAD 405 時に AbortController 付き GET でヘッダ検証し HTML 応答を拒否する", async () => {
        let aborted = false;
        const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
            if (init?.method === "HEAD") {
                return Promise.resolve({
                    ok: false,
                    status: 405,
                    url: "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf?forcedownload=1",
                    headers: new Headers(),
                });
            }
            init?.signal?.addEventListener("abort", () => {
                aborted = true;
            });
            return Promise.resolve({
                ok: true,
                status: 200,
                url: "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf?forcedownload=1",
                headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
            });
        });
        vi.stubGlobal("fetch", fetchMock);

        await expect(
            preflightCookieDownload(
                "https://wsdmoodle.waseda.jp/pluginfile.php/55/mod_resource/content/1/lecture.pdf?forcedownload=1",
                "lecture.pdf",
                "application/pdf"
            )
        ).rejects.toBeInstanceOf(CookieDownloadAuthError);
        expect(aborted).toBe(true);
    });

    it("Cookie 経由が 403 (SERVER_FORBIDDEN) の場合は Blob URL にフォールバックし、ダウンロード履歴にトークンを載せず revokeObjectURL する", async () => {
        const revokeSpy = vi.fn();
        const createObjectUrlSpy = vi.fn(() => "blob:moz-extension://test/uuid-1");
        vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: createObjectUrlSpy, revokeObjectURL: revokeSpy }));
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            url: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/55/mod_resource/content/1/lecture.pdf?token=SUPER_SECRET",
            blob: () => Promise.resolve(new Blob(["pdf-bytes"], { type: "application/pdf" })),
        });
        vi.stubGlobal("fetch", fetchMock);

        let callCount = 0;
        downloadMock.mockImplementation(() => {
            callCount++;
            const id = callCount === 1 ? 10 : 11;
            setTimeout(() => {
                if (callCount === 1) {
                    onChangedListeners.forEach((fn) =>
                        fn({ id, state: { current: "interrupted" }, error: { current: "SERVER_FORBIDDEN" } })
                    );
                } else {
                    onChangedListeners.forEach((fn) => fn({ id, state: { current: "complete" } }));
                }
            }, 0);
            return Promise.resolve(id);
        });

        const adapter = new LocalDownloadsAdapter({
            sleepFn: () => Promise.resolve(),
            preflightCookieFn: () => Promise.resolve(),
            getTokenFn: () => Promise.resolve("SUPER_SECRET"),
            useOffscreenBlob: false,
        });

        const result = await adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/lecture.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_first",
        });

        expect(result).toMatchObject({ targetFileId: 11, usedAuthMethod: "blob" });
        expect(downloadMock).toHaveBeenCalledTimes(2);
        const blobDownloadUrl = downloadMock.mock.calls[1][0].url as string;
        expect(blobDownloadUrl.startsWith("blob:")).toBe(true);
        expect(blobDownloadUrl).not.toContain("SUPER_SECRET");
        expect(blobDownloadUrl).not.toContain("token");
        expect(revokeSpy).toHaveBeenCalledWith("blob:moz-extension://test/uuid-1");
    });

    it("一時エラー (NETWORK_FAILED) は 2s → 5s のバックオフで最大2回リトライする", async () => {
        const delays: number[] = [];
        let attempts = 0;

        downloadMock.mockImplementation(() => {
            attempts++;
            const id = 100 + attempts;
            setTimeout(() => {
                if (attempts <= 2) {
                    onChangedListeners.forEach((fn) =>
                        fn({ id, state: { current: "interrupted" }, error: { current: "NETWORK_FAILED" } })
                    );
                } else {
                    onChangedListeners.forEach((fn) => fn({ id, state: { current: "complete" } }));
                }
            }, 0);
            return Promise.resolve(id);
        });

        const adapter = new LocalDownloadsAdapter({
            sleepFn: (ms) => {
                delays.push(ms);
                return Promise.resolve();
            },
            preflightCookieFn: () => Promise.resolve(),
        });

        const result = await adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/lecture.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_only",
        });

        expect(result.targetFileId).toBe(103);
        expect(attempts).toBe(3);
        expect(delays).toEqual([2000, 5000]);
    });

    it("進行が止まったダウンロードは無活動タイムアウトで失敗し、onChanged更新があるとタイマーがリセットされる", async () => {
        vi.useFakeTimers();

        // 1. 無活動でタイムアウトするケース
        downloadMock.mockResolvedValueOnce(501);
        const adapter = new LocalDownloadsAdapter({
            inactivityTimeoutMs: 60_000,
            sleepFn: () => Promise.resolve(),
            preflightCookieFn: () => Promise.resolve(),
        });

        const hungPromise = adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/hung.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_only",
        });
        const hungExpectation = expect(hungPromise).rejects.toThrow("DOWNLOAD_TIMEOUT");

        await vi.advanceTimersByTimeAsync(60_000);
        await hungExpectation;
        expect(cancelMock).toHaveBeenCalledWith(501);

        // 2. 40秒ごとに進行イベントが来れば60秒を超えてもタイムアウトせず完了するケース
        downloadMock.mockResolvedValueOnce(502);
        const onProgress = vi.fn();
        const activePromise = adapter.saveFile({
            item: makeItem(),
            relativePath: "WasedaMoodle/テスト科目/第1回/large.pdf",
            conflictAction: "overwrite",
            authMode: "cookie_only",
            onProgress,
        });

        await vi.advanceTimersByTimeAsync(40_000);
        onChangedListeners.forEach((fn) => fn({ id: 502, bytesReceived: { current: 500_000 } }));
        await vi.advanceTimersByTimeAsync(40_000);
        onChangedListeners.forEach((fn) => fn({ id: 502, state: { current: "complete" } }));

        const result = await activePromise;
        expect(result.targetFileId).toBe(502);
        expect(onProgress).toHaveBeenCalledTimes(1);
    });
});
