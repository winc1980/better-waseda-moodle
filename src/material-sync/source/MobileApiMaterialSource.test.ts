import { describe, expect, it, vi } from "vitest";
import type { CourseSection } from "@/common/api/moodle/core_course";
import type { GetAssignmentsResponse } from "@/common/api/moodle/mod_assign";

vi.mock("@/common/util/context", () => ({
    assertExtensionContext: vi.fn(),
    getCurrentExtensionContext: vi.fn(() => "background"),
}));

import {
    buildSectionLookupByCmid,
    isAuthError,
    parseAssignmentsToMaterials,
    parseCourseContentsToMaterials,
} from "./MobileApiMaterialSource";
import { LoginRequiredError } from "@/common/error";

const ANONYMIZED_COURSE_CONTENTS_FIXTURE: CourseSection[] = [
    {
        id: 5001,
        name: "第1回 イントロダクション",
        summary: "",
        summaryformat: 1,
        section: 1,
        modules: [
            {
                id: 9001,
                instance: 301,
                name: "講義スライド01",
                modname: "resource",
                contents: [
                    {
                        type: "file",
                        filename: "01_intro.pdf",
                        filepath: "/",
                        filesize: 245760,
                        fileurl:
                            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/12345/mod_resource/content/1/01_intro.pdf?forcedownload=1&token=SHOULD_BE_STRIPPED",
                        timemodified: 1712000000,
                        mimetype: "application/pdf",
                    },
                ],
            },
            {
                id: 9002,
                instance: 302,
                name: "配布ソースコード一式",
                modname: "folder",
                contents: [
                    {
                        type: "file",
                        filename: "main.py",
                        filepath: "/src/week1/",
                        filesize: 1024,
                        fileurl:
                            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/12346/mod_folder/content/0/src/week1/main.py?wstoken=SECRET",
                        timemodified: 1712000100,
                        mimetype: "text/x-python",
                    },
                ],
            },
            {
                id: 9003,
                instance: 303,
                name: "外部リンク（対象外）",
                modname: "url",
                contents: [
                    {
                        type: "url",
                        filename: "External",
                        filesize: 0,
                        fileurl: "https://example.org/ref",
                    },
                ],
            },
            {
                id: 9004,
                instance: 304,
                name: "Webページ（対象外）",
                modname: "page",
                contents: [
                    {
                        type: "file",
                        filename: "index.html",
                        filesize: 512,
                        fileurl:
                            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/12348/mod_page/content/1/index.html",
                    },
                ],
            },
            {
                id: 9005,
                instance: 305,
                name: "ブック（対象外）",
                modname: "book",
                contents: [
                    {
                        type: "file",
                        filename: "chapter1.html",
                        filesize: 512,
                        fileurl:
                            "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/12349/mod_book/chapter/1/chapter1.html",
                    },
                ],
            },
            {
                id: 9010,
                instance: 401,
                name: "レポート課題1",
                modname: "assign",
            },
        ],
    },
];

const ANONYMIZED_ASSIGNMENTS_FIXTURE: GetAssignmentsResponse = {
    courses: [
        {
            id: 42001,
            fullname: "2026 春学期 計算機科学入門",
            assignments: [
                {
                    id: 401,
                    cmid: 9010,
                    course: 42001,
                    name: "レポート課題1",
                    duedate: 1713000000,
                    introattachments: [
                        {
                            filename: "report1_spec.pdf",
                            filepath: "/",
                            filesize: 81920,
                            fileurl:
                                "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/12350/mod_assign/introattachment/0/report1_spec.pdf?token=LEAK_ME_NOT",
                            timemodified: 1712100000,
                            mimetype: "application/pdf",
                        },
                    ],
                },
                {
                    id: 402,
                    cmid: 9011,
                    course: 42001,
                    name: "添付なし課題",
                    introattachments: [],
                },
            ],
        },
    ],
};

describe("MobileApiMaterialSource parsers", () => {
    it("core_course_get_contents フィクスチャから resource / folder のみ抽出しトークンを除去する", () => {
        const items = parseCourseContentsToMaterials(
            { id: 42001, name: "計算機科学入門", year: 2026 },
            ANONYMIZED_COURSE_CONTENTS_FIXTURE
        );

        expect(items).toHaveLength(2);

        expect(items[0]).toMatchObject({
            itemKey: "42001:9001:course_content:01_intro.pdf",
            courseId: 42001,
            courseName: "計算機科学入門",
            courseYear: 2026,
            sectionNumber: 1,
            sectionName: "第1回 イントロダクション",
            moduleId: 9001,
            moduleInstanceId: 301,
            moduleName: "resource",
            sourceType: "course_content",
            filename: "01_intro.pdf",
            filesize: 245760,
            timemodified: 1712000000,
        });
        expect(items[0].fileurl).not.toContain("token=");
        expect(items[0].fileurl).not.toContain("SHOULD_BE_STRIPPED");

        expect(items[1]).toMatchObject({
            itemKey: "42001:9002:course_content:src/week1/main.py",
            moduleId: 9002,
            moduleName: "folder",
            filepath: "/src/week1/",
            filename: "main.py",
        });
        expect(items[1].fileurl).not.toContain("wstoken=");
    });

    it("mod_assign_get_assignments フィクスチャから introattachments を抽出しセクション情報を紐付ける", () => {
        const lookup = buildSectionLookupByCmid(ANONYMIZED_COURSE_CONTENTS_FIXTURE);
        const items = parseAssignmentsToMaterials(
            { id: 42001, name: "計算機科学入門", year: 2026 },
            ANONYMIZED_ASSIGNMENTS_FIXTURE,
            lookup
        );

        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            itemKey: "42001:9010:assign_intro:report1_spec.pdf",
            courseId: 42001,
            sectionNumber: 1,
            sectionName: "第1回 イントロダクション",
            moduleId: 9010,
            moduleInstanceId: 401,
            moduleName: "assign",
            activityTitle: "レポート課題1",
            sourceType: "assign_intro",
            filename: "report1_spec.pdf",
            filesize: 81920,
            timemodified: 1712100000,
        });
        expect(items[0].fileurl).not.toContain("token=");
        expect(items[0].fileurl).not.toContain("LEAK_ME_NOT");
    });

    it("isAuthError はトークン・セッション無効のみ true とし、コース単位の accessexception は false とする", () => {
        vi.stubGlobal("browser", { i18n: { getMessage: (k: string) => k } });
        try {
            expect(isAuthError(new LoginRequiredError())).toBe(true);
            expect(isAuthError(new Error("Moodle API error: Invalid token (errorcode: invalidtoken)"))).toBe(true);
            expect(isAuthError(new Error("Moodle API error: (errorcode: servicerequireslogin)"))).toBe(true);
            expect(isAuthError(new Error("Moodle API error: (errorcode: invalidsesskey)"))).toBe(true);
            expect(isAuthError(new Error("QR code image not found"))).toBe(true);

            // コース単位の権限エラーは認証エラー扱いにしない
            expect(
                isAuthError(
                    new Error(
                        "Moodle API error: Access control exception (exception: webservice_access_exception, errorcode: accessexception)"
                    )
                )
            ).toBe(false);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
