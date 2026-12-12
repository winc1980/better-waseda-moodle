import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigKey } from "../config/config";

const mockDoAutoLogin = vi.fn<() => Promise<void>>();
const mockGetConfig = vi.fn();
const mockFetchWithCredentials = vi.fn();

vi.mock("../util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

vi.mock("./auto-login", () => ({
    doAutoLogin: (...args: unknown[]) => mockDoAutoLogin(...(args as [])),
}));

vi.mock("../config/config", async () => {
    const actual = await vi.importActual<typeof import("../config/config")>("../config/config");
    return {
        ...actual,
        getConfig: (key: ConfigKey) => mockGetConfig(key),
    };
});

vi.mock("../util/fetch", () => ({
    fetchWithCredentials: (...args: unknown[]) => mockFetchWithCredentials(...args),
}));

describe("session-key-cache", () => {
    let localStore: Record<string, unknown>;

    beforeEach(() => {
        vi.resetModules();
        mockDoAutoLogin.mockReset();
        mockGetConfig.mockReset();
        mockFetchWithCredentials.mockReset();
        localStore = {};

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
            },
            i18n: {
                getMessage: vi.fn((key: string) => key),
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("有効なキャッシュがある場合はそのまま返す", async () => {
        localStore.session_key_cache = {
            sessionKey: "cached-key",
            expireAt: Date.now() + 60_000,
        };

        const { getSessionKey } = await import("./session-key-cache");
        const key = await getSessionKey();

        expect(key).toBe("cached-key");
        expect(mockFetchWithCredentials).not.toHaveBeenCalled();
        expect(mockDoAutoLogin).not.toHaveBeenCalled();
    });

    it("キャッシュが無い場合はpreferences.phpからsesskeyを取得して保存する", async () => {
        mockFetchWithCredentials.mockResolvedValue({
            ok: true,
            url: "https://wsdmoodle.waseda.jp/user/preferences.php",
            text: () =>
                Promise.resolve(
                    '<a href="https://wsdmoodle.waseda.jp/login/logout.php?sesskey=freshKey123">Log out</a>'
                ),
        });

        const { getSessionKey } = await import("./session-key-cache");
        const key = await getSessionKey();

        expect(key).toBe("freshKey123");
        expect(mockFetchWithCredentials).toHaveBeenCalledWith("https://wsdmoodle.waseda.jp/user/preferences.php");
        expect((localStore.session_key_cache as { sessionKey: string }).sessionKey).toBe("freshKey123");
        expect(mockDoAutoLogin).not.toHaveBeenCalled();
    });

    it("キャッシュが期限切れの場合は再取得して更新する", async () => {
        localStore.session_key_cache = {
            sessionKey: "expired-key",
            expireAt: Date.now() - 1000,
        };
        mockFetchWithCredentials.mockResolvedValue({
            ok: true,
            url: "https://wsdmoodle.waseda.jp/user/preferences.php",
            text: () => Promise.resolve('M.cfg = {"sesskey":"renewedKey456"};'),
        });

        const { getSessionKey } = await import("./session-key-cache");
        const key = await getSessionKey();

        expect(key).toBe("renewedKey456");
        expect((localStore.session_key_cache as { sessionKey: string }).sessionKey).toBe("renewedKey456");
    });

    it("ログインページへリダイレクトされ自動ログイン有効ならdoAutoLogin後にキャッシュを再読込して返す", async () => {
        mockFetchWithCredentials.mockResolvedValue({
            ok: true,
            url: "https://wsdmoodle.waseda.jp/login/index.php",
            text: () => Promise.resolve("<html>login</html>"),
        });
        mockGetConfig.mockImplementation((key: ConfigKey) => {
            if (key === ConfigKey.AutoLoginEnabled) return true;
            if (key === ConfigKey.LoginInfo) return { userId: "user@waseda.jp", password: "secret" };
            return undefined;
        });

        const { getSessionKey, setSessionKeyCache } = await import("./session-key-cache");
        mockDoAutoLogin.mockImplementation(async () => {
            await setSessionKeyCache("autoLoggedInKey789");
        });

        const key = await getSessionKey();

        expect(mockDoAutoLogin).toHaveBeenCalledTimes(1);
        expect(key).toBe("autoLoggedInKey789");
    });

    it("ログインページへリダイレクトされ自動ログイン無効ならLoginRequiredErrorを投げる", async () => {
        mockFetchWithCredentials.mockResolvedValue({
            ok: true,
            url: "https://wsdmoodle.waseda.jp/login/index.php",
            text: () => Promise.resolve("<html>login</html>"),
        });
        mockGetConfig.mockImplementation((key: ConfigKey) => {
            if (key === ConfigKey.AutoLoginEnabled) return false;
            if (key === ConfigKey.LoginInfo) return { userId: "", password: "" };
            return undefined;
        });

        const { LoginRequiredError } = await import("../error");
        const { getSessionKey } = await import("./session-key-cache");

        await expect(getSessionKey()).rejects.toBeInstanceOf(LoginRequiredError);
        expect(mockDoAutoLogin).not.toHaveBeenCalled();
    });
});
