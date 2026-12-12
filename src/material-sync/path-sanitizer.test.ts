import { describe, expect, it } from "vitest";
import {
    MAX_RELATIVE_PATH_LENGTH,
    MAX_SEGMENT_LENGTH,
    buildMaterialRelativePath,
    resolveCourseName,
    resolveMaterialPaths,
    sanitizePathSegment,
} from "./path-sanitizer";
import { RemoteMaterialItem } from "./types";

const makeItem = (overrides: Partial<RemoteMaterialItem> = {}): RemoteMaterialItem => ({
    itemKey: "101:2001:course_content:lecture01.pdf",
    courseId: 101,
    courseName: "アルゴリズム論",
    courseYear: 2026,
    sectionNumber: 1,
    sectionName: "第1回 ガイダンス",
    moduleId: 2001,
    moduleName: "resource",
    activityTitle: "第1回資料",
    sourceType: "course_content",
    filename: "lecture01.pdf",
    filepath: "/",
    fileurl: "https://wsdmoodle.waseda.jp/webservice/pluginfile.php/10/mod_resource/content/1/lecture01.pdf",
    filesize: 1024,
    timemodified: 1700000000,
    ...overrides,
});

describe("path-sanitizer", () => {
    it("禁止文字・連続空白・連続アンダースコア・先頭末尾の空白とドットを正規化する", () => {
        expect(sanitizePathSegment('  foo<>:"/\\|?*\x01bar   baz___qux..  ')).toBe("foo_bar baz_qux");
        expect(sanitizePathSegment("   ")).toBe("unnamed");
        expect(sanitizePathSegment(".")).toBe("unnamed");
        expect(sanitizePathSegment("..")).toBe("unnamed");
        expect(sanitizePathSegment("...   ...")).toBe("unnamed");
    });

    it("Unicode NFC正規化を適用する", () => {
        const nfd = "か\u3099き\u3099.pdf"; // がぎ.pdf in NFD
        const sanitized = sanitizePathSegment(nfd, MAX_SEGMENT_LENGTH, true);
        expect(sanitized).toBe("がぎ.pdf");
        expect(sanitized).toBe(sanitized.normalize("NFC"));
    });

    it("Windows予約名に先頭アンダースコアを付与する", () => {
        expect(sanitizePathSegment("CON")).toBe("_CON");
        expect(sanitizePathSegment("prn.pdf", 60, true)).toBe("_prn.pdf");
        expect(sanitizePathSegment("aux")).toBe("_aux");
        expect(sanitizePathSegment("NUL.txt", 60, true)).toBe("_NUL.txt");
        expect(sanitizePathSegment("COM1")).toBe("_COM1");
        expect(sanitizePathSegment("com9.docx", 60, true)).toBe("_com9.docx");
        expect(sanitizePathSegment("LPT1")).toBe("_LPT1");
        expect(sanitizePathSegment("lpt9.pdf", 60, true)).toBe("_lpt9.pdf");
        expect(sanitizePathSegment("CONSOLE")).toBe("CONSOLE");
    });

    it("60文字超のファイル名は拡張子を保って切り詰める", () => {
        const longName = `${"a".repeat(80)}.pdf`;
        const sanitized = sanitizePathSegment(longName, MAX_SEGMENT_LENGTH, true);
        expect(Array.from(sanitized).length).toBeLessThanOrEqual(MAX_SEGMENT_LENGTH);
        expect(sanitized.endsWith(".pdf")).toBe(true);
    });

    it("科目名解決は CourseNameOverrides → course.name → course_{id} の優先順になる", () => {
        expect(resolveCourseName(101, "元の科目名", { "101": "カスタム名" })).toBe("カスタム名");
        expect(resolveCourseName(101, "元の科目名", {})).toBe("元の科目名");
        expect(resolveCourseName(101, "   ", {})).toBe("course_101");
        expect(resolveCourseName(101, undefined, {})).toBe("course_101");
    });

    it("相対パス全体が160文字を超える場合、section→course→filenameの順に短縮しfilenameは拡張子+6桁ハッシュを保持する", () => {
        const item = makeItem({
            courseName: "C".repeat(60),
            sectionName: "S".repeat(60),
            filepath: `/${"P".repeat(40)}/`,
            filename: `${"F".repeat(55)}.pptx`,
        });

        const path1 = buildMaterialRelativePath(item, {
            baseDir: "WasedaMoodle",
            pathTemplate: "year_course_section",
        });
        const path2 = buildMaterialRelativePath(item, {
            baseDir: "WasedaMoodle",
            pathTemplate: "year_course_section",
        });

        expect(Array.from(path1).length).toBeLessThanOrEqual(MAX_RELATIVE_PATH_LENGTH);
        expect(path1).toBe(path2); // 決定論的
        expect(path1.endsWith(".pptx")).toBe(true);

        // filename短縮が発動するケースで拡張子＋6桁hexハッシュを確認
        const ultraLongItem = makeItem({
            courseName: "C".repeat(60),
            sectionName: "S".repeat(60),
            filepath: `/${"A".repeat(60)}/${"B".repeat(60)}/${"D".repeat(60)}/`,
            filename: `${"VeryLongLectureSlideName".repeat(3)}.pdf`,
        });
        const shortened = buildMaterialRelativePath(ultraLongItem, {
            baseDir: "WasedaMoodle",
            pathTemplate: "course_section",
            maxTotalLength: 80,
        });
        expect(Array.from(shortened).length).toBeLessThanOrEqual(80);
        expect(shortened).toMatch(/_[0-9a-f]{6}\.pdf$/);
    });

    it("同一パスの重複を __m{moduleId} で決定論的に解決する", () => {
        const itemA = makeItem({
            itemKey: "101:3001:course_content:slides.pdf",
            moduleId: 3001,
            filename: "slides.pdf",
        });
        const itemB = makeItem({
            itemKey: "101:3002:course_content:SLIDES.PDF",
            moduleId: 3002,
            filename: "SLIDES.PDF",
        });
        const itemUnique = makeItem({
            itemKey: "101:3003:course_content:notes.pdf",
            moduleId: 3003,
            filename: "notes.pdf",
        });

        const map = resolveMaterialPaths([itemB, itemUnique, itemA], {
            baseDir: "WasedaMoodle",
            pathTemplate: "course_section",
        });

        expect(map.get(itemA.itemKey)).toBe("WasedaMoodle/アルゴリズム論/第1回 ガイダンス/slides__m3001.pdf");
        expect(map.get(itemB.itemKey)).toBe("WasedaMoodle/アルゴリズム論/第1回 ガイダンス/SLIDES__m3002.PDF");
        expect(map.get(itemUnique.itemKey)).toBe("WasedaMoodle/アルゴリズム論/第1回 ガイダンス/notes.pdf");
    });

    it("長いbaseDirと深いサブパスが重なってもbaseDir込みで全体160文字以内に収まる", () => {
        const deepItem = makeItem({
            courseName: "CourseName".repeat(6),
            sectionName: "SectionName".repeat(6),
            filepath: "/level1_long_dir/level2_long_dir/level3_long_dir/level4_long_dir/level5_long_dir/level6_long_dir/",
            filename: `${"DeepNestedDocument".repeat(4)}.pdf`,
        });

        const pathWithLongBase = buildMaterialRelativePath(deepItem, {
            baseDir: "WasedaMoodle/SubFolderAlpha/SubFolderBeta/SubFolderGamma",
            pathTemplate: "year_course_section",
        });

        expect(Array.from(pathWithLongBase).length).toBeLessThanOrEqual(MAX_RELATIVE_PATH_LENGTH);
        expect(pathWithLongBase.endsWith(".pdf")).toBe(true);

        // 直接呼び出しで極端に長いbaseDirが渡されても160文字を超えない
        const extremePath = buildMaterialRelativePath(deepItem, {
            baseDir: `${"VeryLongBaseDirSegment".repeat(3)}/${"AnotherLongSegment".repeat(4)}`,
            pathTemplate: "year_course_section",
        });
        expect(Array.from(extremePath).length).toBeLessThanOrEqual(MAX_RELATIVE_PATH_LENGTH);
    });
});
