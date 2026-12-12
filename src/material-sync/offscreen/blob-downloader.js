/* global chrome */
const activeBlobUrls = new Set();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message !== "object") {
        return;
    }

    if (message.type === "bwm-material-sync-fetch-blob") {
        (async () => {
            try {
                const response = await fetch(message.url, { credentials: "omit" });
                if (!response.ok) {
                    sendResponse({
                        ok: false,
                        status: response.status,
                        error: `HTTP ${response.status} ${response.statusText}`,
                    });
                    return;
                }

                const contentType = response.headers.get("content-type") || "";
                const finalUrl = response.url || "";
                if (
                    finalUrl.startsWith("https://wsdmoodle.waseda.jp/login/") ||
                    finalUrl.startsWith("https://login.microsoftonline.com/") ||
                    finalUrl.startsWith("https://iaidp.ia.waseda.jp/")
                ) {
                    sendResponse({
                        ok: false,
                        status: response.status,
                        error: "Redirected to login page",
                    });
                    return;
                }

                const blob = await response.blob();
                const blobUrl = URL.createObjectURL(blob);
                activeBlobUrls.add(blobUrl);

                sendResponse({
                    ok: true,
                    blobUrl,
                    size: blob.size,
                    contentType,
                });
            } catch (error) {
                sendResponse({
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        })();
        return true;
    }

    if (message.type === "bwm-material-sync-revoke-blob") {
        try {
            if (typeof message.blobUrl === "string") {
                URL.revokeObjectURL(message.blobUrl);
                activeBlobUrls.delete(message.blobUrl);
            }
            sendResponse({ ok: true });
        } catch (error) {
            sendResponse({ ok: false, error: String(error) });
        }
        return false;
    }
});
