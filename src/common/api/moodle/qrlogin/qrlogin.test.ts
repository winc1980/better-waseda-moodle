import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/common/util/fetch", () => ({
    fetchHTML: vi.fn(),
}));

vi.mock("../moodle", () => ({
    callMoodleAPI: vi.fn(),
}));

describe("qrlogin offscreen handling", () => {
    const offscreenUrl = "chrome-extension://test-id/common/api/moodle/qrlogin/qr-scanner.html";
    let getContexts: ReturnType<typeof vi.fn>;
    let createDocument: ReturnType<typeof vi.fn>;
    let closeDocument: ReturnType<typeof vi.fn>;
    let sendMessage: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.resetModules();
        getContexts = vi.fn().mockResolvedValue([]);
        createDocument = vi.fn().mockResolvedValue(undefined);
        closeDocument = vi.fn().mockResolvedValue(undefined);
        sendMessage = vi.fn().mockResolvedValue({ data: "ltgopenlmsapp://https://wsdmoodle.waseda.jp?qrlogin=abc&userid=1" });

        vi.stubGlobal("chrome", {
            runtime: {
                ContextType: { OFFSCREEN_DOCUMENT: "OFFSCREEN_DOCUMENT" },
                getURL: vi.fn((path: string) => `chrome-extension://test-id/${path}`),
                getContexts,
                sendMessage,
            },
            offscreen: {
                Reason: { BLOBS: "BLOBS" },
                createDocument,
                closeDocument,
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("既存の同一offscreenドキュメントがあればcreateDocumentせず再利用し、finallyでcloseDocumentする", async () => {
        getContexts.mockResolvedValue([{ documentUrl: offscreenUrl }]);

        const { scanQRCodeWithOffscreen } = await import("./qrlogin");
        const data = await scanQRCodeWithOffscreen("data:image/png;base64,xxx");

        expect(data).toBe("ltgopenlmsapp://https://wsdmoodle.waseda.jp?qrlogin=abc&userid=1");
        expect(createDocument).not.toHaveBeenCalled();
        expect(closeDocument).toHaveBeenCalledTimes(1);
    });

    it("エラー時もfinallyでcloseDocumentを呼び出す", async () => {
        sendMessage.mockResolvedValue({ error: "QR decode failed" });

        const { scanQRCodeWithOffscreen } = await import("./qrlogin");
        await expect(scanQRCodeWithOffscreen("data:image/png;base64,bad")).rejects.toThrow("QR decode failed");

        expect(createDocument).toHaveBeenCalledTimes(1);
        expect(closeDocument).toHaveBeenCalledTimes(1);
    });

    it("並列呼び出しはsynchronizedで直列化される", async () => {
        const events: string[] = [];
        createDocument.mockImplementation(async () => {
            events.push("create");
            await Promise.resolve();
        });
        sendMessage.mockImplementation(async (msg: { image: string }) => {
            events.push(`scan:${msg.image}`);
            await new Promise((resolve) => setTimeout(resolve, 15));
            return { data: `scanned:${msg.image}` };
        });
        closeDocument.mockImplementation(async () => {
            events.push("close");
            await Promise.resolve();
        });

        const { scanQRCodeWithOffscreen } = await import("./qrlogin");
        const [r1, r2] = await Promise.all([scanQRCodeWithOffscreen("img1"), scanQRCodeWithOffscreen("img2")]);

        expect(r1).toBe("scanned:img1");
        expect(r2).toBe("scanned:img2");
        expect(events).toEqual(["create", "scan:img1", "close", "create", "scan:img2", "close"]);
    });
});
