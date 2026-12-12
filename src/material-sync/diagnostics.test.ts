import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    (globalThis as { browser?: unknown }).browser = {
        i18n: {
            getMessage: (key: string) => (key === "locale" ? "ja" : key),
        },
    };
});

const mockResolveWebServiceToken = vi.fn<() => Promise<string>>();

vi.mock("@/common/util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

vi.mock("@/common/api/moodle/mobileAPI", () => ({
    resolveWebServiceToken: () => mockResolveWebServiceToken(),
    clearWebServiceTokenCache: vi.fn(),
}));

import { diagnoseWebServiceToken } from "./diagnostics";

describe("diagnostics", () => {
    beforeEach(() => {
        mockResolveWebServiceToken.mockReset();
        vi.stubGlobal("browser", {
            storage: {
                local: {
                    get: vi.fn(() =>
                        Promise.resolve({
                            moodle_ws_token_cache: { token: "abcd1234secret9999wxyz", fetchedAt: Date.now() },
                        })
                    ),
                },
            },
            i18n: {
                getMessage: vi.fn((k: string) => (k === "locale" ? "ja" : k)),
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("diagnoseWebServiceToken はトークン文字列の一部も返さず長さのみ返す", async () => {
        const secret = "abcd1234secret9999wxyz";
        mockResolveWebServiceToken.mockResolvedValue(secret);

        const result = await diagnoseWebServiceToken();
        const serialized = JSON.stringify(result);

        expect(result).toEqual({
            ok: true,
            tokenLength: secret.length,
            cachedInStorageLocal: true,
        });
        expect("tokenPreview" in result).toBe(false);
        expect(serialized).not.toContain("abcd");
        expect(serialized).not.toContain("wxyz");
        expect(serialized).not.toContain("secret");
    });
});
