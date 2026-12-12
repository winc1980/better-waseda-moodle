import { limitRate } from "@/common/util/limit-rate";
import md5 from "md5";
import { MoodleRequest } from "./moodle";
import { ensureLogin } from "@/common/auto-login/auto-login";
import { getWebServiceTokenFromQRCode } from "./qrlogin/qrlogin";

export const MOODLE_WS_TOKEN_CACHE_KEY = "moodle_ws_token_cache";

export type WebServiceTokenCache = {
    token: string;
    fetchedAt: number;
};

const RETRYABLE_TOKEN_ERROR_CODES = new Set(["invalidtoken", "accessexception"]);

/**
 * Moodle Mobile App用のAPIトークンを取得する
 */
export async function getWebServiceToken(): Promise<string> {
    await ensureLogin();

    if (process.env.VENDOR === "firefox") {
        // FirefoxではWebRequestを使ってリダイレクト先のURLを取得できる

        const passport = Math.random() * 1000;
        const url = `https://wsdmoodle.waseda.jp/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=${passport}&urlscheme=moodlemobile`;

        const redirectUrlPromise = new Promise<string>((resolve, reject) => {
            const listener = (details: browser.webRequest._OnHeadersReceivedDetails) => {
                browser.webRequest.onHeadersReceived.removeListener(listener);

                const location = details.responseHeaders?.find((header) => header.name.toLowerCase() === "location");
                if (!location || !location.value) {
                    reject(new Error("No location header"));
                    return;
                }
                resolve(location.value);
            };

            browser.webRequest.onHeadersReceived.addListener(listener, { urls: [url] }, ["responseHeaders"]);
        });

        fetch(url).catch(() => {
            // ltgopenlmsapp://〜みたいなURLにリダイレクトされるのでエラーになる
        });

        const redirectUrl = await redirectUrlPromise;
        if (!redirectUrl.startsWith("ltgopenlmsapp://token=")) {
            throw new Error("Invalid redirect URL");
        }

        const base64 = redirectUrl.substring("ltgopenlmsapp://token=".length);
        const str = atob(base64);
        const split = str.split(":::");
        if (split.length !== 2) {
            throw new Error("Invalid token");
        }
        const [signature, token] = split;

        if (signature !== md5(`https://wsdmoodle.waseda.jp${passport}`)) {
            throw new Error("Invalid signature");
        }

        return token;
    } else {
        // ChromeではWebRequestが使えないので、プロファイルページのQRコードからトークンを取得する
        return getWebServiceTokenFromQRCode();
    }
}

let webServiceTokenCache: string | null = null;
let inFlightTokenRefresh: Promise<string> | null = null;

/**
 * 永続化されたトークンキャッシュを読み込む。
 */
export async function getCachedWebServiceToken(): Promise<string | null> {
    if (webServiceTokenCache) {
        return webServiceTokenCache;
    }

    const stored = (await browser.storage.local.get(MOODLE_WS_TOKEN_CACHE_KEY))[MOODLE_WS_TOKEN_CACHE_KEY] as
        | WebServiceTokenCache
        | undefined;
    if (stored && typeof stored.token === "string" && stored.token.length > 0) {
        webServiceTokenCache = stored.token;
        return stored.token;
    }

    return null;
}

/**
 * トークンをメモリと browser.storage.local に保存する。
 *
 * @param token - 保存するトークン
 */
export async function setCachedWebServiceToken(token: string): Promise<void> {
    webServiceTokenCache = token;
    const entry: WebServiceTokenCache = {
        token,
        fetchedAt: Date.now(),
    };
    await browser.storage.local.set({ [MOODLE_WS_TOKEN_CACHE_KEY]: entry });
}

/**
 * トークンキャッシュをメモリと browser.storage.local から削除する。
 */
export async function clearWebServiceTokenCache(): Promise<void> {
    webServiceTokenCache = null;
    await browser.storage.local.remove(MOODLE_WS_TOKEN_CACHE_KEY);
}

/**
 * 失効したトークンを再取得する。
 * 並行呼び出しは単一の in-flight Promise を共有し、既に別トークンへ更新済みなら再取得しない。
 *
 * @param failedToken - 失敗した呼び出しが使用していたトークン（省略時は強制再取得）
 * @returns 更新後のトークン
 */
export function refreshWebServiceToken(failedToken?: string): Promise<string> {
    if (inFlightTokenRefresh) {
        return inFlightTokenRefresh;
    }

    if (failedToken !== undefined && webServiceTokenCache !== null && webServiceTokenCache !== failedToken) {
        return Promise.resolve(webServiceTokenCache);
    }

    const refreshPromise = (async (): Promise<string> => {
        if (failedToken !== undefined) {
            const current = await getCachedWebServiceToken();
            if (current && current !== failedToken) {
                return current;
            }
        }
        await clearWebServiceTokenCache();
        const token = await getWebServiceToken();
        await setCachedWebServiceToken(token);
        return token;
    })();

    inFlightTokenRefresh = refreshPromise;
    void refreshPromise
        .finally(() => {
            if (inFlightTokenRefresh === refreshPromise) {
                inFlightTokenRefresh = null;
            }
        })
        .catch(() => undefined);

    return refreshPromise;
}

/**
 * キャッシュがあればそれを返し、なければトークンを取得して永続化する。
 *
 * @param forceRefresh - true の場合はキャッシュを無視して再取得する
 * @returns Web Service トークン
 */
export async function resolveWebServiceToken(forceRefresh = false): Promise<string> {
    if (forceRefresh) {
        return await refreshWebServiceToken();
    }
    if (inFlightTokenRefresh) {
        return await inFlightTokenRefresh;
    }
    if (webServiceTokenCache) {
        return webServiceTokenCache;
    }
    const cached = await getCachedWebServiceToken();
    if (cached) {
        return cached;
    }
    return await refreshWebServiceToken();
}

const postMoodleMobileAPI = limitRate(1000, async (token: string, request: MoodleRequest<unknown>): Promise<any> => {
    const formData = new FormData();
    formData.append("wstoken", token);
    formData.append("wsfunction", request.methodname);

    const serialize = (path: string, value: any) => {
        if (value === undefined) {
            return;
        } else if (value === null) {
            formData.append(path, "null");
        } else if (typeof value === "boolean" || typeof value === "number") {
            formData.append(path, value.toString());
        } else if (typeof value === "string") {
            formData.append(path, value);
        } else if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                serialize(`${path}[${i}]`, value[i]);
            }
        } else {
            for (const key of Object.keys(value)) {
                serialize(`${path}[${key}]`, value[key]);
            }
        }
    };

    if (request.args !== undefined) {
        if (typeof request.args !== "object" || request.args === null) {
            throw new Error("Invalid args");
        }

        for (const key of Object.keys(request.args)) {
            serialize(key, (request.args as any)[key]);
        }
    }

    const response = await fetch("https://wsdmoodle.waseda.jp/webservice/rest/server.php?moodlewsrestformat=json", {
        method: "POST",
        body: formData,
    });

    return response.json();
});

/**
 * Moodle Mobile Web Service API を呼び出す。
 * トークンが無効な場合はキャッシュを削除して1回だけ再取得・再試行する。
 *
 * @param request - API リクエスト
 * @returns API レスポンス
 */
export async function callMoodleMobileAPI<T, U>(request: MoodleRequest<T>): Promise<U> {
    const token = await resolveWebServiceToken();
    let json = await postMoodleMobileAPI(token, request);

    if (json?.exception && RETRYABLE_TOKEN_ERROR_CODES.has(json.errorcode)) {
        const refreshedToken = await refreshWebServiceToken(token);
        json = await postMoodleMobileAPI(refreshedToken, request);
    }

    if (json?.exception) {
        throw new Error(
            `Moodle API error: ${json.message} (exception: ${json.exception}, errorcode: ${json.errorcode})`
        );
    }

    return json;
}
