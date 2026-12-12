import { fetchHTML } from "@/common/util/fetch";
import { synchronized } from "@/common/util/synchronized";
import { MoodleSuccessResponse, callMoodleAPI } from "../moodle";

const QR_SCANNER_OFFSCREEN_PATH = "common/api/moodle/qrlogin/qr-scanner.html";

/**
 * Offscreenドキュメントを使ってQRコード画像を解析する。
 * 同時呼び出しを排他し、既存ドキュメントを確認したうえで必ずクローズする。
 */
export const scanQRCodeWithOffscreen = synchronized(async (qrCodeImage: string): Promise<string> => {
    const offscreenUrl = chrome.runtime.getURL(QR_SCANNER_OFFSCREEN_PATH);
    const contextType = (chrome.runtime.ContextType?.OFFSCREEN_DOCUMENT ??
        "OFFSCREEN_DOCUMENT") as chrome.runtime.ContextType;

    const existingContexts =
        typeof chrome.runtime.getContexts === "function"
            ? await chrome.runtime.getContexts({
                  contextTypes: [contextType],
              })
            : [];

    const hasSameDocument = existingContexts.some((context) => context.documentUrl === offscreenUrl);
    if (!hasSameDocument) {
        if (existingContexts.length > 0) {
            await chrome.offscreen.closeDocument();
        }
        await chrome.offscreen.createDocument({
            url: offscreenUrl,
            justification: "QR code scanner",
            reasons: [chrome.offscreen.Reason.BLOBS],
        });
    }

    try {
        const result: { data: string } | { error: string } = await chrome.runtime.sendMessage({
            type: "qr-scanner",
            image: qrCodeImage,
        });

        if ("error" in result) {
            throw new Error(result.error);
        }

        return result.data;
    } finally {
        try {
            await chrome.offscreen.closeDocument();
        } catch {
            // 既に閉じられている場合は無視する
        }
    }
});

/**
 * プロファイルページのQRコードからトークンを取得する
 */
export async function getWebServiceTokenFromQRCode(): Promise<string> {
    const userProfilePage = await fetchHTML("https://wsdmoodle.waseda.jp/user/profile.php");
    const qrCodeImageElem = userProfilePage.getElementById("qrcode")?.getElementsByTagName("img")[0];
    if (!qrCodeImageElem) throw new Error("QR code image not found");
    const qrCodeImage = qrCodeImageElem.getAttribute("src");
    if (!qrCodeImage) throw new Error("QR code image not found");

    const scannedData = await scanQRCodeWithOffscreen(qrCodeImage);

    // ltgopenlmsapp://https://wsdmoodle.waseda.jp?qrlogin=...&userid=...
    const loginUrl = new URL(scannedData);
    const qrloginkey = loginUrl.searchParams.get("qrlogin");
    if (!qrloginkey) throw new Error("QR login token not found");
    const userid = loginUrl.searchParams.get("userid");
    if (!userid) throw new Error("User ID not found");

    const response: MoodleSuccessResponse<{ token: string }> = await callMoodleAPI([
        {
            methodname: "tool_mobile_get_tokens_for_qr_login",
            args: { qrloginkey, userid },
        },
    ]);

    return response[0].data.token;
}
