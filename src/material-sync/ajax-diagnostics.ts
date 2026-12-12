import { decode } from "html-entities";
import { CourseSection, core_course_get_contents } from "@/common/api/moodle/core_course";
import { getSessionKey } from "@/common/auto-login/session-key-cache";
import { synchronized } from "@/common/util/synchronized";
import { normalizeSubpath, parseCourseContentsToMaterials } from "./source/MobileApiMaterialSource";
import { isLoginRedirectUrl } from "./targets/LocalDownloadsAdapter";

export const MOODLE_ORIGIN = "https://wsdmoodle.waseda.jp";
export const DIAGNOSTIC_DNR_RULE_ID = 90001;

const MATERIAL_MODNAMES = new Set(["resource", "folder"]);

export type AjaxCourseContentFileSummary = {
    key: string;
    moduleId: number;
    modname: string;
    activityTitle: string;
    sectionNumber: number;
    sectionName: string;
    filename: string;
    filepath: string;
    hasFileUrl: boolean;
    fileurl?: string;
    hasFileSize: boolean;
    filesize?: number;
    hasTimeModified: boolean;
    timemodified?: number;
    mimetype?: string;
};

export type AjaxCourseContentsDiagResult = {
    ok: boolean;
    courseid: number;
    sesskeyObtained: boolean;
    sesskeyLength?: number;
    sessionRuleApplied: boolean;
    sessionRuleRemoved: boolean;
    httpStatus?: number;
    errorcode?: string;
    exception?: string;
    error?: string;
    sectionCount?: number;
    fileCount?: number;
    fieldCoverage?: {
        totalFiles: number;
        withFileUrl: number;
        withFileSize: number;
        withTimeModified: number;
    };
    files?: AjaxCourseContentFileSummary[];
};

export type CourseFormatModuleSummary = {
    cmid: number | string;
    name: string;
    modname: string;
    url?: string;
    hasUrl: boolean;
    sectionid?: number | string;
    visible?: boolean;
};

export type AjaxCourseFormatStateDiagResult = {
    ok: boolean;
    courseid: number;
    sesskeyObtained: boolean;
    sesskeyLength?: number;
    sessionRuleApplied: boolean;
    sessionRuleRemoved: boolean;
    httpStatus?: number;
    errorcode?: string;
    exception?: string;
    error?: string;
    moduleCount?: number;
    modnameCounts?: Record<string, number>;
    resourceAndFolderCount?: number;
    resourceAndFolderWithUrlCount?: number;
    resourceAndFolderItems?: CourseFormatModuleSummary[];
    modulesSample?: CourseFormatModuleSummary[];
};

export type HtmlCourseLinkItem = {
    cmid: string;
    modname: "resource" | "folder";
    url: string;
    title: string;
};

export type HtmlResourceProbeResult = {
    testedResourceUrl: string;
    testedTitle: string;
    resolutionMethod: "redirect_location" | "html_link" | "none";
    redirectStatus?: number;
    resolvedPluginFileUrl?: string;
    isPluginFileUrl: boolean;
    redirectedToLogin: boolean;
    headChecked: boolean;
    headStatus?: number;
    hasContentLength: boolean;
    contentLength?: number;
    hasLastModified: boolean;
    lastModified?: string;
    contentType?: string;
    contentDisposition?: string;
    error?: string;
};

export type HtmlCourseFallbackDiagResult = {
    ok: boolean;
    courseid: number;
    httpStatus?: number;
    redirectedToLogin: boolean;
    resourceLinkCount: number;
    folderLinkCount: number;
    resourceLinksSample: HtmlCourseLinkItem[];
    folderLinksSample: HtmlCourseLinkItem[];
    resourceProbe?: HtmlResourceProbeResult;
    error?: string;
};

export type TokenVsAjaxComparisonResult = {
    courseid: number;
    tokenResult: {
        ok: boolean;
        sectionCount?: number;
        fileCount?: number;
        error?: string;
    };
    ajaxResult: {
        ok: boolean;
        sectionCount?: number;
        fileCount?: number;
        errorcode?: string;
        error?: string;
        fieldCoverage?: AjaxCourseContentsDiagResult["fieldCoverage"];
    };
    comparison?: {
        tokenFileCount: number;
        ajaxFileCount: number;
        commonCount: number;
        onlyInTokenCount: number;
        onlyInAjaxCount: number;
        fieldDiffCount: number;
        onlyInToken: { key: string; moduleId: number; modname: string; filename: string }[];
        onlyInAjax: { key: string; moduleId: number; modname: string; filename: string }[];
        fieldDiffs: { key: string; filename: string; diffs: string[] }[];
    };
};

/**
 * URL から sesskey / token / wstoken を除去する純粋関数。
 *
 * @param rawUrl - 元の URL
 * @returns 認証パラメータを除去した URL
 */
export function sanitizeDiagnosticUrl(rawUrl: string): string {
    try {
        const url = new URL(rawUrl, MOODLE_ORIGIN);
        url.searchParams.delete("sesskey");
        url.searchParams.delete("token");
        url.searchParams.delete("wstoken");
        return url.toString();
    } catch {
        return rawUrl.replace(/([?&])(sesskey|wstoken|token)=[^&#]*/gi, "$1$2=REDACTED");
    }
}

/**
 * エラーメッセージ等から秘密値（sesskey 等）を伏せ字化する。
 *
 * @param text - 対象文字列
 * @param secrets - 伏せる秘密文字列配列
 * @returns 伏せ字化済み文字列
 */
export function redactSecrets(text: string, secrets: string[]): string {
    let sanitized = text.replace(/([?&])(sesskey|wstoken|token)=[^&\s"']*/gi, "$1$2=REDACTED");
    for (const secret of secrets) {
        if (secret && secret.length >= 4) {
            sanitized = sanitized.split(secret).join("[REDACTED]");
        }
    }
    return sanitized;
}

/**
 * `core_course_get_contents` の応答から診断用のファイル一覧・項目有無サマリを抽出する純粋関数。
 *
 * @param sections - `core_course_get_contents` の応答セクション配列
 * @returns セクション数・ファイル一覧・各項目の充足率
 */
export function summarizeCourseContentsForDiagnostic(sections: CourseSection[]): {
    sectionCount: number;
    fileCount: number;
    fieldCoverage: {
        totalFiles: number;
        withFileUrl: number;
        withFileSize: number;
        withTimeModified: number;
    };
    files: AjaxCourseContentFileSummary[];
} {
    const files: AjaxCourseContentFileSummary[] = [];

    for (const section of sections) {
        const sectionNumber = section.section;
        const sectionName = section.name || `Section ${section.section}`;

        for (const mod of section.modules ?? []) {
            if (!MATERIAL_MODNAMES.has(mod.modname)) {
                continue;
            }
            for (const content of mod.contents ?? []) {
                if (content.type !== "file" || !content.filename) {
                    continue;
                }
                const filepath = content.filepath ?? "/";
                const normalizedSubpath = normalizeSubpath(filepath);
                const key = `${mod.id}:${normalizedSubpath}${content.filename}`;
                const hasFileUrl = typeof content.fileurl === "string" && content.fileurl.length > 0;
                const hasFileSize = typeof content.filesize === "number" && Number.isFinite(content.filesize);
                const hasTimeModified =
                    typeof content.timemodified === "number" &&
                    Number.isFinite(content.timemodified) &&
                    content.timemodified > 0;

                files.push({
                    key,
                    moduleId: mod.id,
                    modname: mod.modname,
                    activityTitle: mod.name,
                    sectionNumber,
                    sectionName,
                    filename: content.filename,
                    filepath,
                    hasFileUrl,
                    fileurl: hasFileUrl ? sanitizeDiagnosticUrl(content.fileurl!) : undefined,
                    hasFileSize,
                    filesize: hasFileSize ? content.filesize : undefined,
                    hasTimeModified,
                    timemodified: hasTimeModified ? content.timemodified : undefined,
                    mimetype: content.mimetype,
                });
            }
        }
    }

    const withFileUrl = files.filter((f) => f.hasFileUrl).length;
    const withFileSize = files.filter((f) => f.hasFileSize).length;
    const withTimeModified = files.filter((f) => f.hasTimeModified).length;

    return {
        sectionCount: sections.length,
        fileCount: files.length,
        fieldCoverage: {
            totalFiles: files.length,
            withFileUrl,
            withFileSize,
            withTimeModified,
        },
        files,
    };
}

/**
 * `core_courseformat_get_state` の応答データ（JSON文字列またはオブジェクト）を解析する純粋関数。
 *
 * @param rawData - `result.data`
 * @returns モジュール件数・種別集計・resource/folder一覧
 */
export function parseCourseFormatState(rawData: unknown): {
    moduleCount: number;
    modnameCounts: Record<string, number>;
    resourceAndFolderCount: number;
    resourceAndFolderWithUrlCount: number;
    resourceAndFolderItems: CourseFormatModuleSummary[];
    modules: CourseFormatModuleSummary[];
} {
    const parsed = typeof rawData === "string" ? (JSON.parse(rawData) as Record<string, unknown>) : rawData;
    const cmList =
        parsed && typeof parsed === "object" && Array.isArray((parsed as { cm?: unknown }).cm)
            ? ((parsed as { cm: Record<string, unknown>[] }).cm ?? [])
            : [];

    const modnameCounts: Record<string, number> = {};
    const modules: CourseFormatModuleSummary[] = [];

    for (const cm of cmList) {
        const modname = String(cm.module ?? cm.modname ?? "unknown");
        modnameCounts[modname] = (modnameCounts[modname] ?? 0) + 1;

        const rawUrl = typeof cm.url === "string" && cm.url.trim().length > 0 ? cm.url.trim() : undefined;
        const normalizedUrl = rawUrl ? sanitizeDiagnosticUrl(rawUrl) : undefined;
        const cmid =
            typeof cm.id === "number" || typeof cm.id === "string"
                ? cm.id
                : typeof cm.cmid === "number" || typeof cm.cmid === "string"
                  ? cm.cmid
                  : "unknown";

        modules.push({
            cmid,
            name: decode(String(cm.name ?? "")),
            modname,
            url: normalizedUrl,
            hasUrl: Boolean(normalizedUrl),
            sectionid:
                typeof cm.sectionid === "number" || typeof cm.sectionid === "string" ? cm.sectionid : undefined,
            visible: typeof cm.visible === "boolean" ? cm.visible : undefined,
        });
    }

    const resourceAndFolderItems = modules.filter((m) => MATERIAL_MODNAMES.has(m.modname));
    const resourceAndFolderWithUrlCount = resourceAndFolderItems.filter((m) => m.hasUrl).length;

    return {
        moduleCount: modules.length,
        modnameCounts,
        resourceAndFolderCount: resourceAndFolderItems.length,
        resourceAndFolderWithUrlCount,
        resourceAndFolderItems,
        modules,
    };
}

/**
 * `/course/view.php?id=...` の HTML から `/mod/resource/view.php?id=` および `/mod/folder/view.php?id=` リンクを抽出する純粋関数。
 *
 * @param html - コースページの HTML 文字列
 * @param baseUrl - 相対 URL 解決用のベース URL
 * @returns resource / folder のリンク一覧（cmid で重複排除済み）
 */
export function parseCourseViewHtmlLinks(
    html: string,
    baseUrl = MOODLE_ORIGIN
): {
    resourceLinks: HtmlCourseLinkItem[];
    folderLinks: HtmlCourseLinkItem[];
} {
    const resourceMap = new Map<string, HtmlCourseLinkItem>();
    const folderMap = new Map<string, HtmlCourseLinkItem>();

    const anchorRegex = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi;
    let match: RegExpExecArray | null;

    while ((match = anchorRegex.exec(html)) !== null) {
        const rawHref = decode(match[1] ?? match[2] ?? "").trim();
        if (!rawHref) continue;

        let resolved: URL;
        try {
            resolved = new URL(rawHref, baseUrl);
        } catch {
            continue;
        }

        let modname: "resource" | "folder" | null = null;
        if (resolved.pathname === "/mod/resource/view.php") {
            modname = "resource";
        } else if (resolved.pathname === "/mod/folder/view.php") {
            modname = "folder";
        }
        if (!modname) continue;

        const cmid = resolved.searchParams.get("id")?.trim();
        if (!cmid || !/^\d+$/.test(cmid)) continue;

        const innerText = decode(match[3].replace(/<[^>]+>/g, " "))
            .replace(/\s+/g, " ")
            .trim();

        const targetMap = modname === "resource" ? resourceMap : folderMap;
        const cleanUrl = `${resolved.origin}${resolved.pathname}?id=${encodeURIComponent(cmid)}`;
        const existing = targetMap.get(cmid);
        if (!existing || (!existing.title && innerText)) {
            targetMap.set(cmid, {
                cmid,
                modname,
                url: cleanUrl,
                title: innerText || `${modname}_${cmid}`,
            });
        }
    }

    return {
        resourceLinks: Array.from(resourceMap.values()),
        folderLinks: Array.from(folderMap.values()),
    };
}

/**
 * `/mod/resource/view.php` の HTML 本文から `pluginfile.php` のリンクを抽出する純粋関数（リダイレクトされない表示形式向け）。
 *
 * @param html - resource view ページの HTML
 * @param baseUrl - 相対 URL 解決用のベース URL
 * @returns 検出した `pluginfile.php` URL（見つからない場合は null）
 */
export function extractPluginFileUrlFromHtml(html: string, baseUrl = MOODLE_ORIGIN): string | null {
    const attrRegex = /(?:href|src|data)\s*=\s*(?:"([^"]*pluginfile\.php[^"]*)"|'([^']*pluginfile\.php[^']*)')/i;
    const match = html.match(attrRegex);
    const candidate = decode(match?.[1] ?? match?.[2] ?? "").trim();
    if (!candidate) return null;

    try {
        const resolved = new URL(candidate, baseUrl);
        if (resolved.pathname.includes("/pluginfile.php/")) {
            return sanitizeDiagnosticUrl(resolved.toString());
        }
    } catch {
        return null;
    }
    return null;
}

/**
 * URL が信頼できる Moodle の `pluginfile.php` URL かどうかを判定する純粋関数。
 *
 * @param url - 判定対象 URL
 * @returns `https://wsdmoodle.waseda.jp` 上の `pluginfile.php` URL なら true
 */
export function isTrustedPluginFileUrl(url: string | undefined): boolean {
    if (!url) return false;
    try {
        const parsed = new URL(url);
        return (
            parsed.protocol === "https:" &&
            parsed.hostname === "wsdmoodle.waseda.jp" &&
            parsed.pathname.includes("/pluginfile.php/")
        );
    } catch {
        return false;
    }
}

/**
 * トークン（QR）方式と Cookie + sesskey（ajax）方式のファイル取得結果を比較する純粋関数。
 *
 * @param tokenFiles - QR トークン方式で取得したファイル一覧
 * @param ajaxFiles - ajax 方式で取得したファイル一覧
 * @returns 件数・差分・項目差異の比較結果
 */
export function compareCourseContentFileLists(
    tokenFiles: AjaxCourseContentFileSummary[],
    ajaxFiles: AjaxCourseContentFileSummary[]
): NonNullable<TokenVsAjaxComparisonResult["comparison"]> {
    const tokenMap = new Map<string, AjaxCourseContentFileSummary>();
    for (const f of tokenFiles) {
        tokenMap.set(f.key, f);
    }
    const ajaxMap = new Map<string, AjaxCourseContentFileSummary>();
    for (const f of ajaxFiles) {
        ajaxMap.set(f.key, f);
    }

    const onlyInToken: { key: string; moduleId: number; modname: string; filename: string }[] = [];
    const onlyInAjax: { key: string; moduleId: number; modname: string; filename: string }[] = [];
    const fieldDiffs: { key: string; filename: string; diffs: string[] }[] = [];
    let commonCount = 0;

    for (const [key, tf] of tokenMap.entries()) {
        const af = ajaxMap.get(key);
        if (!af) {
            onlyInToken.push({ key, moduleId: tf.moduleId, modname: tf.modname, filename: tf.filename });
            continue;
        }
        commonCount++;

        const diffs: string[] = [];
        if (tf.filesize !== af.filesize) {
            diffs.push(`filesize: token=${String(tf.filesize)} vs ajax=${String(af.filesize)}`);
        }
        if (tf.timemodified !== af.timemodified) {
            diffs.push(`timemodified: token=${String(tf.timemodified)} vs ajax=${String(af.timemodified)}`);
        }
        const normalizePluginPath = (u?: string): string =>
            u ? u.replace("/webservice/pluginfile.php/", "/pluginfile.php/") : "";
        if (normalizePluginPath(tf.fileurl) !== normalizePluginPath(af.fileurl)) {
            diffs.push("fileurl path differs");
        }

        if (diffs.length > 0) {
            fieldDiffs.push({ key, filename: tf.filename, diffs });
        }
    }

    for (const [key, af] of ajaxMap.entries()) {
        if (!tokenMap.has(key)) {
            onlyInAjax.push({ key, moduleId: af.moduleId, modname: af.modname, filename: af.filename });
        }
    }

    return {
        tokenFileCount: tokenFiles.length,
        ajaxFileCount: ajaxFiles.length,
        commonCount,
        onlyInTokenCount: onlyInToken.length,
        onlyInAjaxCount: onlyInAjax.length,
        fieldDiffCount: fieldDiffs.length,
        onlyInToken,
        onlyInAjax,
        fieldDiffs,
    };
}

/**
 * 診断用の DNR セッションルール（拡張発・対象 ajax URL 限定で User-Agent: MoodleMobile を付与）の定義を組み立てる純粋関数。
 *
 * @param methodname - 対象の Moodle ajax メソッド名
 * @param extensionOriginUrl - `browser.runtime.getURL("")` の値
 * @returns DNR ルール定義
 */
export function buildDiagnosticMobileUaRule(
    methodname: string,
    extensionOriginUrl: string
): browser.declarativeNetRequest.Rule {
    const initiatorDomain = new URL(extensionOriginUrl).hostname;
    return {
        id: DIAGNOSTIC_DNR_RULE_ID,
        priority: 10,
        condition: {
            urlFilter: `|${MOODLE_ORIGIN}/lib/ajax/service.php*info=${methodname}`,
            initiatorDomains: [initiatorDomain],
            resourceTypes: ["xmlhttprequest", "other"],
        },
        action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "User-Agent", operation: "set", value: "MoodleMobile" }],
        },
    };
}

type SerializedAjaxDiagnosticResult = {
    ok: boolean;
    sesskeyObtained: boolean;
    sesskeyLength?: number;
    sessionRuleApplied: boolean;
    sessionRuleRemoved: boolean;
    httpStatus?: number;
    data?: unknown;
    errorcode?: string;
    exception?: string;
    error?: string;
};

/**
 * DNR セッションルールの適用→実行→確実削除を直列化して実行し、結果に削除成否を反映する。
 */
const runSerializedAjaxDiagnostic = synchronized(
    async (methodname: string, args: Record<string, unknown>): Promise<SerializedAjaxDiagnosticResult> => {
        const dnr = typeof browser !== "undefined" ? browser.declarativeNetRequest : undefined;
        const updateRules =
            typeof dnr?.updateSessionRules === "function"
                ? (opts: browser.declarativeNetRequest._UpdateSessionRulesOptions) => dnr.updateSessionRules(opts)
                : typeof dnr?.updateDynamicRules === "function"
                  ? (opts: browser.declarativeNetRequest._UpdateDynamicRulesOptions) => dnr.updateDynamicRules(opts)
                  : null;

        let sesskey: string;
        try {
            sesskey = await getSessionKey();
        } catch (error) {
            return {
                ok: false,
                sesskeyObtained: false,
                sessionRuleApplied: false,
                sessionRuleRemoved: false,
                error: redactSecrets(error instanceof Error ? error.message : String(error), []),
            };
        }

        let sessionRuleApplied = false;
        let sessionRuleRemoved = false;

        if (updateRules && typeof browser?.runtime?.getURL === "function") {
            const rule = buildDiagnosticMobileUaRule(methodname, browser.runtime.getURL(""));
            await updateRules({
                removeRuleIds: [DIAGNOSTIC_DNR_RULE_ID],
                addRules: [rule],
            });
            sessionRuleApplied = true;
        }

        let outcome: {
            ok: boolean;
            httpStatus?: number;
            data?: unknown;
            errorcode?: string;
            exception?: string;
            error?: string;
        };

        try {
            const endpoint = `${MOODLE_ORIGIN}/lib/ajax/service.php?sesskey=${encodeURIComponent(
                sesskey
            )}&info=${encodeURIComponent(methodname)}`;

            const response = await fetch(endpoint, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify([{ index: 0, methodname, args }]),
            });

            const httpStatus = response.status;
            if (!response.ok) {
                outcome = { ok: false, httpStatus, error: `HTTP ${response.status} ${response.statusText}` };
            } else {
                const json = (await response.json()) as unknown;
                if (!Array.isArray(json) || json.length === 0) {
                    const errObj = json as { error?: string; errorcode?: string; exception?: string } | null;
                    outcome = {
                        ok: false,
                        httpStatus,
                        errorcode: errObj?.errorcode,
                        exception: errObj?.exception,
                        error: redactSecrets(errObj?.error ?? "Unexpected non-array response from ajax endpoint", [
                            sesskey,
                        ]),
                    };
                } else {
                    const first = json[0] as {
                        error?: boolean;
                        data?: unknown;
                        exception?: { errorcode?: string; message?: string; exception?: string };
                    };
                    if (first.error) {
                        outcome = {
                            ok: false,
                            httpStatus,
                            errorcode: first.exception?.errorcode,
                            exception: first.exception?.exception,
                            error: redactSecrets(first.exception?.message ?? "Moodle ajax error", [sesskey]),
                        };
                    } else {
                        outcome = { ok: true, httpStatus, data: first.data };
                    }
                }
            }
        } catch (error) {
            outcome = {
                ok: false,
                error: redactSecrets(error instanceof Error ? error.message : String(error), [sesskey]),
            };
        } finally {
            if (updateRules && sessionRuleApplied) {
                try {
                    await updateRules({ removeRuleIds: [DIAGNOSTIC_DNR_RULE_ID] });
                    sessionRuleRemoved = true;
                } catch (e) {
                    console.warn("Failed to remove diagnostic DNR rule:", e);
                }
            }
        }

        return {
            ...outcome,
            sesskeyObtained: true,
            sesskeyLength: sesskey.length,
            sessionRuleApplied,
            sessionRuleRemoved,
        };
    }
);

/**
 * 診断1: Cookie + sesskey + 動的 DNR ルール（MoodleMobile UA）で `core_course_get_contents` を試験する。
 *
 * @param courseid - 対象コース ID
 * @returns 診断結果
 */
export async function diagnoseAjaxCourseContents(courseid: number): Promise<AjaxCourseContentsDiagResult> {
    const res = await runSerializedAjaxDiagnostic("core_course_get_contents", { courseid });
    if (!res.ok) {
        return {
            ok: false,
            courseid,
            sesskeyObtained: res.sesskeyObtained,
            sesskeyLength: res.sesskeyLength,
            sessionRuleApplied: res.sessionRuleApplied,
            sessionRuleRemoved: res.sessionRuleRemoved,
            httpStatus: res.httpStatus,
            errorcode: res.errorcode,
            exception: res.exception,
            error: res.error,
        };
    }

    const sections = Array.isArray(res.data) ? (res.data as CourseSection[]) : [];
    const summary = summarizeCourseContentsForDiagnostic(sections);

    return {
        ok: true,
        courseid,
        sesskeyObtained: res.sesskeyObtained,
        sesskeyLength: res.sesskeyLength,
        sessionRuleApplied: res.sessionRuleApplied,
        sessionRuleRemoved: res.sessionRuleRemoved,
        httpStatus: res.httpStatus,
        sectionCount: summary.sectionCount,
        fileCount: summary.fileCount,
        fieldCoverage: summary.fieldCoverage,
        files: summary.files,
    };
}

/**
 * 診断2: Cookie + sesskey + 動的 DNR ルールで `core_courseformat_get_state` を試験する。
 *
 * @param courseid - 対象コース ID
 * @returns 診断結果
 */
export async function diagnoseAjaxCourseFormatState(courseid: number): Promise<AjaxCourseFormatStateDiagResult> {
    const res = await runSerializedAjaxDiagnostic("core_courseformat_get_state", { courseid });
    if (!res.ok) {
        return {
            ok: false,
            courseid,
            sesskeyObtained: res.sesskeyObtained,
            sesskeyLength: res.sesskeyLength,
            sessionRuleApplied: res.sessionRuleApplied,
            sessionRuleRemoved: res.sessionRuleRemoved,
            httpStatus: res.httpStatus,
            errorcode: res.errorcode,
            exception: res.exception,
            error: res.error,
        };
    }

    try {
        const parsed = parseCourseFormatState(res.data);
        return {
            ok: true,
            courseid,
            sesskeyObtained: res.sesskeyObtained,
            sesskeyLength: res.sesskeyLength,
            sessionRuleApplied: res.sessionRuleApplied,
            sessionRuleRemoved: res.sessionRuleRemoved,
            httpStatus: res.httpStatus,
            moduleCount: parsed.moduleCount,
            modnameCounts: parsed.modnameCounts,
            resourceAndFolderCount: parsed.resourceAndFolderCount,
            resourceAndFolderWithUrlCount: parsed.resourceAndFolderWithUrlCount,
            resourceAndFolderItems: parsed.resourceAndFolderItems,
            modulesSample: parsed.modules.slice(0, 30),
        };
    } catch (error) {
        return {
            ok: false,
            courseid,
            sesskeyObtained: res.sesskeyObtained,
            sesskeyLength: res.sesskeyLength,
            sessionRuleApplied: res.sessionRuleApplied,
            sessionRuleRemoved: res.sessionRuleRemoved,
            httpStatus: res.httpStatus,
            error: `Failed to parse core_courseformat_get_state data: ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
}

/**
 * 診断3: `/course/view.php?id=<courseId>` の HTML 解析フォールバックを試験する（ダウンロードはしない）。
 * resource の 1 件について `redirect: "manual"` で `pluginfile.php` 解決と HEAD によるメタ情報取得を試す。
 *
 * @param courseid - 対象コース ID
 * @returns 診断結果
 */
export async function diagnoseHtmlCourseFallback(courseid: number): Promise<HtmlCourseFallbackDiagResult> {
    const courseUrl = `${MOODLE_ORIGIN}/course/view.php?id=${encodeURIComponent(String(courseid))}`;
    try {
        const response = await fetch(courseUrl, { credentials: "include", redirect: "follow" });
        const httpStatus = response.status;
        if (isLoginRedirectUrl(response.url)) {
            return {
                ok: false,
                courseid,
                httpStatus,
                redirectedToLogin: true,
                resourceLinkCount: 0,
                folderLinkCount: 0,
                resourceLinksSample: [],
                folderLinksSample: [],
                error: "Redirected to login page",
            };
        }
        if (!response.ok) {
            return {
                ok: false,
                courseid,
                httpStatus,
                redirectedToLogin: false,
                resourceLinkCount: 0,
                folderLinkCount: 0,
                resourceLinksSample: [],
                folderLinksSample: [],
                error: `HTTP ${response.status} ${response.statusText}`,
            };
        }

        const html = await response.text();
        const { resourceLinks, folderLinks } = parseCourseViewHtmlLinks(html, MOODLE_ORIGIN);

        let resourceProbe: HtmlResourceProbeResult | undefined;
        if (resourceLinks.length > 0) {
            const target = resourceLinks[0];
            resourceProbe = await probeResourceLinkWithoutDownload(target);
        }

        return {
            ok: true,
            courseid,
            httpStatus,
            redirectedToLogin: false,
            resourceLinkCount: resourceLinks.length,
            folderLinkCount: folderLinks.length,
            resourceLinksSample: resourceLinks.slice(0, 20),
            folderLinksSample: folderLinks.slice(0, 20),
            resourceProbe,
        };
    } catch (error) {
        return {
            ok: false,
            courseid,
            redirectedToLogin: false,
            resourceLinkCount: 0,
            folderLinkCount: 0,
            resourceLinksSample: [],
            folderLinksSample: [],
            error: redactSecrets(error instanceof Error ? error.message : String(error), []),
        };
    }
}

/**
 * resource リンク 1 件について `redirect: "manual"` で `pluginfile.php` 解決と HEAD 検証を行う（DL なし）。
 *
 * @param target - 検証対象の resource リンク
 * @returns 検証結果
 */
async function probeResourceLinkWithoutDownload(target: HtmlCourseLinkItem): Promise<HtmlResourceProbeResult> {
    try {
        const res = await fetch(target.url, { credentials: "include", redirect: "manual" });
        const redirectStatus = res.status;
        const locationHeader = res.headers?.get("location");

        let resolutionMethod: HtmlResourceProbeResult["resolutionMethod"] = "none";
        let resolvedUrl: string | undefined;

        if (locationHeader) {
            const absLocation = new URL(locationHeader, target.url).toString();
            if (isLoginRedirectUrl(absLocation)) {
                return {
                    testedResourceUrl: target.url,
                    testedTitle: target.title,
                    resolutionMethod: "redirect_location",
                    redirectStatus,
                    isPluginFileUrl: false,
                    redirectedToLogin: true,
                    headChecked: false,
                    hasContentLength: false,
                    hasLastModified: false,
                    error: "Resource redirect pointed to login page",
                };
            }
            resolvedUrl = sanitizeDiagnosticUrl(absLocation);
            resolutionMethod = "redirect_location";
        } else if (res.ok) {
            // リダイレクトされずに表示ページ HTML が返る場合は HTML 内の pluginfile.php リンクを確認
            const contentType = res.headers?.get("content-type")?.toLowerCase() ?? "";
            if (contentType.includes("text/html")) {
                const bodyHtml = await res.text();
                const extracted = extractPluginFileUrlFromHtml(bodyHtml, target.url);
                if (extracted) {
                    resolvedUrl = extracted;
                    resolutionMethod = "html_link";
                }
            }
        }

        const isPluginFile = isTrustedPluginFileUrl(resolvedUrl);
        if (!isPluginFile || !resolvedUrl) {
            return {
                testedResourceUrl: target.url,
                testedTitle: target.title,
                resolutionMethod,
                redirectStatus,
                resolvedPluginFileUrl: resolvedUrl,
                isPluginFileUrl: false,
                redirectedToLogin: false,
                headChecked: false,
                hasContentLength: false,
                hasLastModified: false,
            };
        }

        const headRes = await fetch(resolvedUrl, {
            method: "HEAD",
            credentials: "include",
            redirect: "follow",
        });
        const redirectedToLogin = isLoginRedirectUrl(headRes.url);
        const contentLengthHeader = headRes.headers?.get("content-length");
        const parsedLength =
            contentLengthHeader !== null && contentLengthHeader !== undefined && /^\d+$/.test(contentLengthHeader.trim())
                ? Number(contentLengthHeader.trim())
                : undefined;
        const lastModifiedHeader = headRes.headers?.get("last-modified") ?? undefined;

        return {
            testedResourceUrl: target.url,
            testedTitle: target.title,
            resolutionMethod,
            redirectStatus,
            resolvedPluginFileUrl: resolvedUrl,
            isPluginFileUrl: true,
            redirectedToLogin,
            headChecked: true,
            headStatus: headRes.status,
            hasContentLength: parsedLength !== undefined,
            contentLength: parsedLength,
            hasLastModified: Boolean(lastModifiedHeader),
            lastModified: lastModifiedHeader,
            contentType: headRes.headers?.get("content-type") ?? undefined,
            contentDisposition: headRes.headers?.get("content-disposition") ?? undefined,
        };
    } catch (error) {
        return {
            testedResourceUrl: target.url,
            testedTitle: target.title,
            resolutionMethod: "none",
            isPluginFileUrl: false,
            redirectedToLogin: false,
            headChecked: false,
            hasContentLength: false,
            hasLastModified: false,
            error: redactSecrets(error instanceof Error ? error.message : String(error), []),
        };
    }
}

/**
 * 診断4: 同一コースに対して既存のトークン（QR）方式と Cookie + sesskey（ajax）方式の両方を実行して比較する。
 *
 * @param courseid - 対象コース ID
 * @returns 両方式の成否・件数・項目差分の比較結果
 */
export async function diagnoseCompareTokenAndAjax(courseid: number): Promise<TokenVsAjaxComparisonResult> {
    let tokenFiles: AjaxCourseContentFileSummary[] | null = null;
    let tokenResult: TokenVsAjaxComparisonResult["tokenResult"];

    try {
        const sections = await core_course_get_contents({ courseid });
        const summary = summarizeCourseContentsForDiagnostic(sections);
        // 既存パーサとの整合性も確認
        void parseCourseContentsToMaterials({ id: courseid, name: `course_${courseid}` }, sections);
        tokenFiles = summary.files;
        tokenResult = {
            ok: true,
            sectionCount: summary.sectionCount,
            fileCount: summary.fileCount,
        };
    } catch (error) {
        tokenResult = {
            ok: false,
            error: redactSecrets(error instanceof Error ? error.message : String(error), []),
        };
    }

    const ajaxDiag = await diagnoseAjaxCourseContents(courseid);
    const ajaxResult: TokenVsAjaxComparisonResult["ajaxResult"] = {
        ok: ajaxDiag.ok,
        sectionCount: ajaxDiag.sectionCount,
        fileCount: ajaxDiag.fileCount,
        errorcode: ajaxDiag.errorcode,
        error: ajaxDiag.error,
        fieldCoverage: ajaxDiag.fieldCoverage,
    };

    const comparison =
        tokenFiles !== null && ajaxDiag.ok && ajaxDiag.files
            ? compareCourseContentFileLists(tokenFiles, ajaxDiag.files)
            : undefined;

    return {
        courseid,
        tokenResult,
        ajaxResult,
        comparison,
    };
}
