import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CourseSection } from "@/common/api/moodle/core_course";

const mockGetSessionKey = vi.fn<() => Promise<string>>();
const mockCoreCourseGetContents = vi.fn();

vi.mock("@/common/util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

vi.mock("@/common/auto-login/session-key-cache", () => ({
    getSessionKey: () => mockGetSessionKey(),
}));

vi.mock("@/common/api/moodle/core_course", () => ({
    core_course_get_contents: (...args: unknown[]) => mockCoreCourseGetContents(...args),
}));

import {
    DIAGNOSTIC_DNR_RULE_ID,
    buildDiagnosticMobileUaRule,
    compareCourseContentFileLists,
    diagnoseAjaxCourseContents,
    diagnoseHtmlCourseFallback,
    extractPluginFileUrlFromHtml,
    isTrustedPluginFileUrl,
    parseCourseFormatState,
    parseCourseViewHtmlLinks,
    redactSecrets,
    sanitizeDiagnosticUrl,
    summarizeCourseContentsForDiagnostic,
} from "./ajax-diagnostics";

describe("ajax-diagnostics pure functions", () => {
    it("sanitizeDiagnosticUrl と redactSecrets は sesskey / token / wstoken を露出させない", () => {
        const cleaned = sanitizeDiagnosticUrl(
            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/1/a.pdf?forcedownload=1&token=AAA&wstoken=BBB&sesskey=CCC"
        );
        expect(cleaned).toBe("https://wsdmoodle.waseda.jp/webservice/pluginfile.php/1/a.pdf?forcedownload=1");
        expect(cleaned).not.toContain("AAA");
        expect(cleaned).not.toContain("BBB");
        expect(cleaned).not.toContain("CCC");

        const redacted = redactSecrets("Error calling ?sesskey=MySecretKey123 with MySecretKey123", ["MySecretKey123"]);
        expect(redacted).not.toContain("MySecretKey123");
    });

    it("summarizeCourseContentsForDiagnostic はセクション数・ファイル数・項目充足率を集計する", () => {
        const sections: CourseSection[] = [
            {
                id: 1,
                name: "第1回",
                summary: "",
                summaryformat: 1,
                section: 1,
                modules: [
                    {
                        id: 10,
                        name: "講義資料",
                        modname: "resource",
                        contents: [
                            {
                                type: "file",
                                filename: "slide1.pdf",
                                filepath: "/",
                                filesize: 1024,
                                fileurl:
                                    "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/10/mod_resource/content/1/slide1.pdf?token=SECRET",
                                timemodified: 1712000000,
                                mimetype: "application/pdf",
                            },
                        ],
                    },
                    {
                        id: 11,
                        name: "配布フォルダ",
                        modname: "folder",
                        contents: [
                            {
                                type: "file",
                                filename: "code.py",
                                filepath: "/src/",
                                filesize: 512,
                                fileurl:
                                    "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/11/mod_folder/content/0/src/code.py",
                                timemodified: 0,
                            },
                        ],
                    },
                    {
                        id: 12,
                        name: "外部リンク",
                        modname: "url",
                        contents: [{ type: "url", filename: "ref", filesize: 0, fileurl: "https://example.com" }],
                    },
                ],
            },
        ];

        const summary = summarizeCourseContentsForDiagnostic(sections);
        expect(summary.sectionCount).toBe(1);
        expect(summary.fileCount).toBe(2);
        expect(summary.fieldCoverage).toEqual({
            totalFiles: 2,
            withFileUrl: 2,
            withFileSize: 2,
            withTimeModified: 1,
        });
        expect(summary.files[0].fileurl).not.toContain("SECRET");
        expect(summary.files[1].key).toBe("11:src/code.py");
    });

    it("parseCourseFormatState は JSON 文字列からモジュール一覧と resource/folder URL 件数を抽出する", () => {
        const rawJson = JSON.stringify({
            course: { id: 101 },
            cm: [
                {
                    id: 1001,
                    name: "第1回スライド &amp; 補足",
                    module: "resource",
                    url: "https://wsdmoodle.waseda.jp/mod/resource/view.php?id=1001",
                    sectionid: 50,
                    visible: true,
                },
                {
                    id: 1002,
                    name: "配布コード",
                    module: "folder",
                    url: "https://wsdmoodle.waseda.jp/mod/folder/view.php?id=1002",
                    sectionid: 50,
                },
                {
                    id: 1003,
                    name: "URLなし資料",
                    module: "resource",
                },
                {
                    id: 1004,
                    name: "レポート課題",
                    module: "assign",
                    url: "https://wsdmoodle.waseda.jp/mod/assign/view.php?id=1004",
                },
            ],
        });

        const parsed = parseCourseFormatState(rawJson);
        expect(parsed.moduleCount).toBe(4);
        expect(parsed.modnameCounts).toEqual({ resource: 2, folder: 1, assign: 1 });
        expect(parsed.resourceAndFolderCount).toBe(3);
        expect(parsed.resourceAndFolderWithUrlCount).toBe(2);
        expect(parsed.resourceAndFolderItems[0].name).toBe("第1回スライド & 補足");
    });

    it("parseCourseViewHtmlLinks は resource/folder リンクを重複排除して抽出する", () => {
        const html = `
            <div>
                <a href="https://wsdmoodle.waseda.jp/mod/resource/view.php?id=2001"><span>第1回 講義スライド</span></a>
                <a href="/mod/resource/view.php?id=2001&amp;forceview=1">重複リンク</a>
                <a href='/mod/folder/view.php?id=2002'>演習ファイル &amp; データ</a>
                <a href="https://wsdmoodle.waseda.jp/mod/assign/view.php?id=2003">課題1</a>
                <a href="https://wsdmoodle.waseda.jp/mod/resource/view.php?id=abc">不正ID</a>
            </div>
        `;

        const parsed = parseCourseViewHtmlLinks(html);
        expect(parsed.resourceLinks).toEqual([
            {
                cmid: "2001",
                modname: "resource",
                url: "https://wsdmoodle.waseda.jp/mod/resource/view.php?id=2001",
                title: "第1回 講義スライド",
            },
        ]);
        expect(parsed.folderLinks).toEqual([
            {
                cmid: "2002",
                modname: "folder",
                url: "https://wsdmoodle.waseda.jp/mod/folder/view.php?id=2002",
                title: "演習ファイル & データ",
            },
        ]);
    });

    it("extractPluginFileUrlFromHtml と isTrustedPluginFileUrl が正しく判定する", () => {
        const html =
            '<object data="https://wsdmoodle.waseda.jp/pluginfile.php/99/mod_resource/content/1/doc.pdf?sesskey=LEAK"></object>';
        const extracted = extractPluginFileUrlFromHtml(html);
        expect(extracted).toBe("https://wsdmoodle.waseda.jp/pluginfile.php/99/mod_resource/content/1/doc.pdf");
        expect(isTrustedPluginFileUrl(extracted ?? undefined)).toBe(true);
        expect(isTrustedPluginFileUrl("http://wsdmoodle.waseda.jp/pluginfile.php/99/doc.pdf")).toBe(false);
        expect(isTrustedPluginFileUrl("https://evil.example.com/pluginfile.php/99/doc.pdf")).toBe(false);
    });

    it("compareCourseContentFileLists は両方式の差分・項目差を正しく計算する", () => {
        const tokenFiles = [
            {
                key: "10:a.pdf",
                moduleId: 10,
                modname: "resource",
                activityTitle: "A",
                sectionNumber: 1,
                sectionName: "S1",
                filename: "a.pdf",
                filepath: "/",
                hasFileUrl: true,
                fileurl: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/10/mod_resource/content/1/a.pdf",
                hasFileSize: true,
                filesize: 1000,
                hasTimeModified: true,
                timemodified: 1700000000,
            },
            {
                key: "11:only_token.pdf",
                moduleId: 11,
                modname: "resource",
                activityTitle: "B",
                sectionNumber: 1,
                sectionName: "S1",
                filename: "only_token.pdf",
                filepath: "/",
                hasFileUrl: true,
                fileurl: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/11/mod_resource/content/1/only_token.pdf",
                hasFileSize: true,
                filesize: 500,
                hasTimeModified: true,
                timemodified: 1700000000,
            },
        ];

        const ajaxFiles = [
            {
                key: "10:a.pdf",
                moduleId: 10,
                modname: "resource",
                activityTitle: "A",
                sectionNumber: 1,
                sectionName: "S1",
                filename: "a.pdf",
                filepath: "/",
                hasFileUrl: true,
                fileurl: "https://wsdmoodle.waseda.jp/pluginfile.php/10/mod_resource/content/1/a.pdf",
                hasFileSize: true,
                filesize: 1000,
                hasTimeModified: false,
                timemodified: undefined,
            },
            {
                key: "12:only_ajax.pdf",
                moduleId: 12,
                modname: "folder",
                activityTitle: "C",
                sectionNumber: 1,
                sectionName: "S1",
                filename: "only_ajax.pdf",
                filepath: "/",
                hasFileUrl: true,
                fileurl: "https://wsdmoodle.waseda.jp/pluginfile.php/12/mod_folder/content/0/only_ajax.pdf",
                hasFileSize: true,
                filesize: 300,
                hasTimeModified: true,
                timemodified: 1700000000,
            },
        ];

        const diff = compareCourseContentFileLists(tokenFiles, ajaxFiles);
        expect(diff.tokenFileCount).toBe(2);
        expect(diff.ajaxFileCount).toBe(2);
        expect(diff.commonCount).toBe(1);
        expect(diff.onlyInTokenCount).toBe(1);
        expect(diff.onlyInAjaxCount).toBe(1);
        expect(diff.fieldDiffCount).toBe(1);
        expect(diff.fieldDiffs[0].diffs[0]).toContain("timemodified");
    });

    it("buildDiagnosticMobileUaRule は拡張発・対象 ajax URL 限定の DNR ルールを生成する", () => {
        const rule = buildDiagnosticMobileUaRule("core_course_get_contents", "chrome-extension://abcdef123456/");
        expect(rule.id).toBe(DIAGNOSTIC_DNR_RULE_ID);
        expect(rule.condition.initiatorDomains).toEqual(["abcdef123456"]);
        expect(rule.condition.urlFilter).toBe(
            "|https://wsdmoodle.waseda.jp/lib/ajax/service.php*info=core_course_get_contents"
        );
        expect(rule.action.requestHeaders).toEqual([
            { header: "User-Agent", operation: "set", value: "MoodleMobile" },
        ]);
    });
});

describe("ajax-diagnostics runtime behavior", () => {
    let updateSessionRulesMock: ReturnType<typeof vi.fn>;
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockGetSessionKey.mockReset();
        mockCoreCourseGetContents.mockReset();
        updateSessionRulesMock = vi.fn().mockResolvedValue(undefined);
        fetchMock = vi.fn();

        vi.stubGlobal("fetch", fetchMock);
        vi.stubGlobal("browser", {
            runtime: {
                getURL: vi.fn(() => "chrome-extension://ext-id-123/"),
            },
            declarativeNetRequest: {
                updateSessionRules: updateSessionRulesMock,
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("diagnoseAjaxCourseContents は失敗時も含めて動的 DNR ルールを必ず削除し、sesskey を返却値に出さない", async () => {
        const secretSesskey = "SUPER_SECRET_SESSKEY_999";
        mockGetSessionKey.mockResolvedValue(secretSesskey);
        fetchMock.mockRejectedValueOnce(new Error(`Network error for ?sesskey=${secretSesskey}`));

        const res = await diagnoseAjaxCourseContents(12345);
        const serialized = JSON.stringify(res);

        expect(res.ok).toBe(false);
        expect(res.sesskeyObtained).toBe(true);
        expect(res.sesskeyLength).toBe(secretSesskey.length);
        expect(res.sessionRuleApplied).toBe(true);
        expect(res.sessionRuleRemoved).toBe(true);
        expect(serialized).not.toContain(secretSesskey);

        // 1回目: ルール追加、2回目: finally でルール削除
        expect(updateSessionRulesMock).toHaveBeenCalledTimes(2);
        expect(updateSessionRulesMock.mock.calls[1][0]).toEqual({ removeRuleIds: [DIAGNOSTIC_DNR_RULE_ID] });
    });

    it("diagnoseHtmlCourseFallback は resource リンクを redirect: manual で解決し、HEAD でメタ情報を取得する", async () => {
        fetchMock
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                url: "https://wsdmoodle.waseda.jp/course/view.php?id=555",
                text: () =>
                    Promise.resolve(
                        '<a href="https://wsdmoodle.waseda.jp/mod/resource/view.php?id=7001">講義資料1</a>' +
                            '<a href="https://wsdmoodle.waseda.jp/mod/folder/view.php?id=7002">フォルダ1</a>'
                    ),
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 303,
                headers: new Headers({
                    location: "https://wsdmoodle.waseda.jp/pluginfile.php/7001/mod_resource/content/1/week1.pdf",
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                url: "https://wsdmoodle.waseda.jp/pluginfile.php/7001/mod_resource/content/1/week1.pdf",
                headers: new Headers({
                    "content-length": "40960",
                    "last-modified": "Wed, 15 Apr 2026 09:00:00 GMT",
                    "content-type": "application/pdf",
                }),
            });

        const res = await diagnoseHtmlCourseFallback(555);
        expect(res.ok).toBe(true);
        expect(res.resourceLinkCount).toBe(1);
        expect(res.folderLinkCount).toBe(1);
        expect(res.resourceProbe).toMatchObject({
            resolutionMethod: "redirect_location",
            redirectStatus: 303,
            isPluginFileUrl: true,
            headChecked: true,
            headStatus: 200,
            hasContentLength: true,
            contentLength: 40960,
            hasLastModified: true,
            lastModified: "Wed, 15 Apr 2026 09:00:00 GMT",
        });

        // 2回目は redirect: manual、3回目は method: HEAD（ダウンロードなし）
        expect(fetchMock.mock.calls[1][1]).toMatchObject({ redirect: "manual" });
        expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: "HEAD" });
    });
});
