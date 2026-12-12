import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportConfig } from "@/common/config/backup";

const mockEnsureLogin = vi.fn<() => Promise<void>>();
const mockGetTokenFromQRCode = vi.fn<() => Promise<string>>();

vi.mock("@/common/auto-login/auto-login", () => ({
    ensureLogin: () => mockEnsureLogin(),
}));

vi.mock("./qrlogin/qrlogin", () => ({
    getWebServiceTokenFromQRCode: () => mockGetTokenFromQRCode(),
}));

describe("mobileAPI token cache and retry", () => {
    let localStore: Record<string, unknown>;
    let syncStore: Record<string, unknown>;
    let mockFetch: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.resetModules();
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
        mockEnsureLogin.mockReset().mockResolvedValue(undefined);
        mockGetTokenFromQRCode.mockReset();

        localStore = {};
        syncStore = {};
        mockFetch = vi.fn();
        process.env.VENDOR = "chrome";

        vi.stubGlobal("fetch", mockFetch);
        vi.stubGlobal("browser", {
            storage: {
                local: {
                    get: vi.fn((keys?: string | string[]) => {
                        if (typeof keys === "string") {
                            return Promise.resolve({ [keys]: localStore[keys] });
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
                sync: {
                    get: vi.fn(() => Promise.resolve({ ...syncStore })),
                    set: vi.fn((items: Record<string, unknown>) => {
                        Object.assign(syncStore, items);
                        return Promise.resolve();
                    }),
                },
            },
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("トークンをstorage.localへ永続化し、SW再起動後も再利用する（storage.syncとexportConfigには含めない）", async () => {
        mockGetTokenFromQRCode.mockResolvedValue("secret-ws-token-1");
        mockFetch.mockResolvedValue({
            json: () => Promise.resolve({ ok: true }),
        });

        const mod1 = await import("./mobileAPI");
        const res1 = await mod1.callMoodleMobileAPI({ methodname: "core_webservice_get_site_info", args: {} });

        expect(res1).toEqual({ ok: true });
        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);
        expect(localStore.moodle_ws_token_cache).toEqual({
            token: "secret-ws-token-1",
            fetchedAt: Date.now(),
        });
        expect(syncStore).toEqual({});

        const exported = await exportConfig();
        expect(exported).not.toContain("secret-ws-token-1");
        expect(exported).not.toContain("moodle_ws_token_cache");

        // SW再起動を模擬してモジュールを再読込
        vi.resetModules();
        const mod2 = await import("./mobileAPI");
        const res2 = await mod2.callMoodleMobileAPI({ methodname: "core_webservice_get_site_info", args: {} });

        expect(res2).toEqual({ ok: true });
        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);
    });

    it("invalidtoken時はキャッシュを消去して1回だけトークンを再取得し再試行する", async () => {
        localStore.moodle_ws_token_cache = {
            token: "stale-token",
            fetchedAt: Date.now() - 10_000,
        };
        mockGetTokenFromQRCode.mockResolvedValue("refreshed-token");

        mockFetch
            .mockResolvedValueOnce({
                json: () =>
                    Promise.resolve({
                        exception: "moodle_exception",
                        errorcode: "invalidtoken",
                        message: "Invalid token",
                    }),
            })
            .mockResolvedValueOnce({
                json: () => Promise.resolve({ courses: [1, 2] }),
            });

        const { callMoodleMobileAPI } = await import("./mobileAPI");
        const callPromise = callMoodleMobileAPI({ methodname: "core_course_get_contents", args: { courseid: 10 } });

        await vi.advanceTimersByTimeAsync(1500);
        const result = await callPromise;

        expect(result).toEqual({ courses: [1, 2] });
        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect((localStore.moodle_ws_token_cache as { token: string }).token).toBe("refreshed-token");
    });

    it("accessexception後の再試行も失敗した場合は無限ループせず例外を投げる", async () => {
        localStore.moodle_ws_token_cache = {
            token: "stale-token",
            fetchedAt: Date.now() - 10_000,
        };
        mockGetTokenFromQRCode.mockResolvedValue("still-bad-token");

        mockFetch.mockResolvedValue({
            json: () =>
                Promise.resolve({
                    exception: "webservice_access_exception",
                    errorcode: "accessexception",
                    message: "Access control exception",
                }),
        });

        const { callMoodleMobileAPI } = await import("./mobileAPI");
        const callPromise = callMoodleMobileAPI({ methodname: "core_course_get_contents", args: { courseid: 10 } });
        const expectation = expect(callPromise).rejects.toThrow("accessexception");

        await vi.advanceTimersByTimeAsync(1500);
        await expectation;

        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);
        expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it("並行呼び出しが同時にinvalidtokenを受けてもトークン再取得はin-flight Promiseを共有して1回だけ実行される", async () => {
        localStore.moodle_ws_token_cache = {
            token: "stale-token",
            fetchedAt: Date.now() - 10_000,
        };

        let resolveTokenFetch!: (token: string) => void;
        mockGetTokenFromQRCode.mockImplementation(
            () =>
                new Promise<string>((resolve) => {
                    resolveTokenFetch = resolve;
                })
        );

        mockFetch.mockImplementation((_url: string, init?: RequestInit) => {
            const form = init?.body as FormData;
            const sentToken = form.get("wstoken");
            if (sentToken === "stale-token") {
                return Promise.resolve({
                    json: () =>
                        Promise.resolve({
                            exception: "moodle_exception",
                            errorcode: "invalidtoken",
                            message: "Invalid token",
                        }),
                });
            }
            return Promise.resolve({
                json: () => Promise.resolve({ ok: true, tokenUsed: sentToken }),
            });
        });

        const { callMoodleMobileAPI } = await import("./mobileAPI");
        const p1 = callMoodleMobileAPI({ methodname: "core_course_get_contents", args: { courseid: 1 } });
        const p2 = callMoodleMobileAPI({ methodname: "core_course_get_contents", args: { courseid: 2 } });

        // 2つの初期リクエストが invalidtoken を受けて再取得待ちになるまで進める
        await vi.advanceTimersByTimeAsync(1500);
        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);

        resolveTokenFetch("shared-fresh-token");
        await vi.advanceTimersByTimeAsync(3000);

        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toEqual({ ok: true, tokenUsed: "shared-fresh-token" });
        expect(r2).toEqual({ ok: true, tokenUsed: "shared-fresh-token" });
        expect(mockGetTokenFromQRCode).toHaveBeenCalledTimes(1);
    });
});
