import { ConfigKey, getConfig } from "../config/config";
import { InvalidResponseError, LoginRequiredError } from "../error";
import { assertExtensionContext } from "../util/context";
import { fetchWithCredentials } from "../util/fetch";
import { doAutoLogin } from "./auto-login";

assertExtensionContext("background");

const SESSION_KEY_CACHE_DURATION = 2 * 60 * 60 * 1000;
const PREFERENCES_URL = "https://wsdmoodle.waseda.jp/user/preferences.php";

type SessionKeyCache = {
    sessionKey: string;
    expireAt: number;
};

/**
 * MoodleページのHTMLからsesskeyを抽出する。
 *
 * @param html - HTML文字列
 * @returns 抽出したsesskey。見つからない場合はnull
 */
export function extractSessionKeyFromHtml(html: string): string | null {
    const logoutMatch = html.match(/"https:\/\/wsdmoodle\.waseda\.jp\/login\/logout\.php\?sesskey=([^"&]+)"/);
    if (logoutMatch?.[1]) {
        return logoutMatch[1];
    }

    const cfgMatch = html.match(/"sesskey"\s*:\s*"([^"]+)"/);
    if (cfgMatch?.[1]) {
        return cfgMatch[1];
    }

    return null;
}

/**
 * レスポンスURLがログインページかどうかを判定する。
 *
 * @param url - レスポンスURL
 * @returns ログインページならtrue
 */
function isLoginPageUrl(url: string): boolean {
    return (
        url.startsWith("https://wsdmoodle.waseda.jp/login/") ||
        url.startsWith("https://login.microsoftonline.com/") ||
        url.startsWith("https://iaidp.ia.waseda.jp/")
    );
}

/**
 * ストレージから有効なセッションキーキャッシュを読み込む。
 */
async function readValidSessionKeyCache(): Promise<string | null> {
    const stored = (await browser.storage.local.get("session_key_cache")).session_key_cache as
        | SessionKeyCache
        | undefined;
    if (stored && typeof stored.sessionKey === "string" && stored.sessionKey.length > 0 && stored.expireAt > Date.now()) {
        return stored.sessionKey;
    }
    return null;
}

/**
 * Waseda Moodleのセッションキーを取得する。
 * キャッシュが有効な場合はキャッシュを返す。
 */
export async function getSessionKey(): Promise<string> {
    const cached = await readValidSessionKeyCache();
    if (cached) {
        return cached;
    }

    const response = await fetchWithCredentials(PREFERENCES_URL);
    if (!isLoginPageUrl(response.url)) {
        if (!response.ok) {
            throw new InvalidResponseError(`HTTP ${response.status} ${response.statusText}`);
        }
        const html = await response.text();
        const sessionKey = extractSessionKeyFromHtml(html);
        if (sessionKey) {
            await setSessionKeyCache(sessionKey);
            return sessionKey;
        }
        throw new InvalidResponseError("cannot find sessionKey");
    }

    const autoLoginEnabled = getConfig(ConfigKey.AutoLoginEnabled);
    const loginInfo = getConfig(ConfigKey.LoginInfo);
    if (!autoLoginEnabled || !loginInfo.userId || !loginInfo.password) {
        throw new LoginRequiredError();
    }

    await doAutoLogin();

    const reloaded = await readValidSessionKeyCache();
    if (!reloaded) {
        throw new Error("session key cache is empty after auto-login");
    }
    return reloaded;
}

/**
 * Waseda Moodleのセッションキーをキャッシュする。
 *
 * @param sessionKey - セッションキー
 */
export async function setSessionKeyCache(sessionKey: string): Promise<void> {
    await browser.storage.local.set({
        session_key_cache: { sessionKey, expireAt: Date.now() + SESSION_KEY_CACHE_DURATION },
    });
}
