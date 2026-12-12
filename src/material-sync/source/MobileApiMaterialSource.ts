import { CourseSection, core_course_get_contents } from "@/common/api/moodle/core_course";
import { GetAssignmentsResponse, mod_assign_get_assignments } from "@/common/api/moodle/mod_assign";
import { MoodleCourse, fetchMoodleCourses } from "@/common/course/provider/moodle";
import { LoginError, LoginRequiredError } from "@/common/error";
import { RemoteMaterialItem } from "../types";
import { CourseMaterialSource } from "./CourseMaterialSource";

const SUPPORTED_CONTENT_MODNAMES = new Set(["resource", "folder"]);

/**
 * MoodleのfilepathをitemKey用の正規化サブパス（末尾スラッシュ付き、ルートなら空文字）に変換する。
 *
 * @param filepath - Moodle上のfilepath（例: "/", "/week1/", "/a/b"）
 * @returns 正規化サブパス（例: "", "week1/", "a/b/"）
 */
export function normalizeSubpath(filepath: string | undefined): string {
    if (!filepath) return "";
    const parts = filepath
        .replace(/\\/g, "/")
        .split("/")
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && p !== "." && p !== "..");
    return parts.length > 0 ? `${parts.join("/")}/` : "";
}

/**
 * URLからtoken / wstokenクエリパラメータを除去する。
 *
 * @param rawUrl - 元のURL
 * @returns トークンを含まないURL
 */
export function stripAuthParamsFromUrl(rawUrl: string): string {
    try {
        const url = new URL(rawUrl);
        url.searchParams.delete("token");
        url.searchParams.delete("wstoken");
        return url.toString();
    } catch {
        return rawUrl;
    }
}

/**
 * `core_course_get_contents` の応答から同期対象資料（resource / folder の file）を抽出する。
 * url / page / book 等は対象外。
 *
 * @param course - コース情報
 * @param course.id - コースID
 * @param course.name - コース表示名
 * @param course.year - 開講年度
 * @param sections - `core_course_get_contents` の応答セクション配列
 * @returns 抽出したリモート資料一覧
 */
export function parseCourseContentsToMaterials(
    course: { id: number; name: string; year?: number },
    sections: CourseSection[]
): RemoteMaterialItem[] {
    const items: RemoteMaterialItem[] = [];

    for (const section of sections) {
        const sectionNumber = section.section;
        const sectionName = section.name || `Section ${section.section}`;

        for (const mod of section.modules ?? []) {
            if (!SUPPORTED_CONTENT_MODNAMES.has(mod.modname)) {
                continue;
            }
            if (!Array.isArray(mod.contents)) {
                continue;
            }

            for (const content of mod.contents) {
                if (content.type !== "file" || !content.filename || !content.fileurl) {
                    continue;
                }

                const filepath = content.filepath ?? "/";
                const normalizedSubpath = normalizeSubpath(filepath);
                const itemKey = `${course.id}:${mod.id}:course_content:${normalizedSubpath}${content.filename}`;

                items.push({
                    itemKey,
                    courseId: course.id,
                    courseName: course.name,
                    courseYear: course.year,
                    sectionNumber,
                    sectionName,
                    moduleId: mod.id,
                    moduleInstanceId: mod.instance,
                    moduleName: mod.modname,
                    activityTitle: mod.name,
                    sourceType: "course_content",
                    filename: content.filename,
                    filepath,
                    fileurl: stripAuthParamsFromUrl(content.fileurl),
                    filesize: typeof content.filesize === "number" ? content.filesize : 0,
                    timemodified: typeof content.timemodified === "number" ? content.timemodified : 0,
                    mimetype: content.mimetype,
                });
            }
        }
    }

    return items;
}

/**
 * `core_course_get_contents` の結果から cmid → セクション情報 の索引を作る。
 *
 * @param sections - コースセクション配列
 * @returns cmid をキーとするセクション情報マップ
 */
export function buildSectionLookupByCmid(
    sections: CourseSection[]
): Map<number, { sectionNumber: number; sectionName: string }> {
    const map = new Map<number, { sectionNumber: number; sectionName: string }>();
    for (const section of sections) {
        for (const mod of section.modules ?? []) {
            map.set(mod.id, {
                sectionNumber: section.section,
                sectionName: section.name || `Section ${section.section}`,
            });
        }
    }
    return map;
}

/**
 * `mod_assign_get_assignments` の応答から課題添付ファイル（introattachments）を抽出する。
 *
 * @param course - コース情報
 * @param course.id - コースID
 * @param course.name - コース表示名
 * @param course.year - 開講年度
 * @param response - `mod_assign_get_assignments` の応答
 * @param sectionsByCmid - cmid からセクション情報を引くマップ（省略可）
 * @returns 抽出した課題添付資料一覧
 */
export function parseAssignmentsToMaterials(
    course: { id: number; name: string; year?: number },
    response: GetAssignmentsResponse,
    sectionsByCmid?: Map<number, { sectionNumber: number; sectionName: string }>
): RemoteMaterialItem[] {
    const items: RemoteMaterialItem[] = [];
    const targetCourse = response.courses?.find((c) => c.id === course.id);
    if (!targetCourse) {
        return items;
    }

    for (const assignment of targetCourse.assignments ?? []) {
        const attachments = assignment.introattachments ?? [];
        if (attachments.length === 0) {
            continue;
        }

        const sectionInfo = sectionsByCmid?.get(assignment.cmid);
        const sectionNumber = sectionInfo?.sectionNumber ?? 0;
        const sectionName = sectionInfo?.sectionName ?? "Assignments";

        for (const attachment of attachments) {
            if (!attachment.filename || !attachment.fileurl) {
                continue;
            }

            const filepath = attachment.filepath ?? "/";
            const normalizedSubpath = normalizeSubpath(filepath);
            const itemKey = `${course.id}:${assignment.cmid}:assign_intro:${normalizedSubpath}${attachment.filename}`;

            items.push({
                itemKey,
                courseId: course.id,
                courseName: course.name,
                courseYear: course.year,
                sectionNumber,
                sectionName,
                moduleId: assignment.cmid,
                moduleInstanceId: assignment.id,
                moduleName: "assign",
                activityTitle: assignment.name,
                sourceType: "assign_intro",
                filename: attachment.filename,
                filepath,
                fileurl: stripAuthParamsFromUrl(attachment.fileurl),
                filesize: typeof attachment.filesize === "number" ? attachment.filesize : 0,
                timemodified: typeof attachment.timemodified === "number" ? attachment.timemodified : 0,
                mimetype: attachment.mimetype,
            });
        }
    }

    return items;
}

/**
 * 認証系エラー（トークン・セッション無効）かどうかを判定する。
 * コース単位の権限エラー（accessexception 等）は含めない。
 *
 * @param error - 捕捉したエラー
 * @returns 認証エラーならtrue
 */
export function isAuthError(error: unknown): boolean {
    if (error instanceof LoginRequiredError || error instanceof LoginError) {
        return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    return (
        /invalidtoken|servicerequireslogin|invalidsesskey|error_login_required|requireloginerror/i.test(message) ||
        message.includes("QR code image not found")
    );
}

/**
 * Moodle Mobile Web Service API を用いた CourseMaterialSource 実装。
 * API 呼び出しは callMoodleMobileAPI / callMoodleAPI の limitRate(1000) により 1 req/sec 直列で実行される。
 */
export class MobileApiMaterialSource implements CourseMaterialSource {
    readonly id = "moodle_mobile_api";

    async listCourses(): Promise<MoodleCourse[]> {
        return await fetchMoodleCourses();
    }

    async listCourseMaterials(course: MoodleCourse, courseDisplayName: string): Promise<RemoteMaterialItem[]> {
        const courseInfo = {
            id: course.id,
            name: courseDisplayName,
            year: course.year,
        };

        // 1 req/sec 直列のため、まず core_course_get_contents を取得し、続けて mod_assign_get_assignments を取得する
        const sections = await core_course_get_contents({ courseid: course.id });
        const contentItems = parseCourseContentsToMaterials(courseInfo, sections);
        const sectionsByCmid = buildSectionLookupByCmid(sections);

        let assignItems: RemoteMaterialItem[] = [];
        try {
            const assignmentsResponse = await mod_assign_get_assignments({ courseids: [course.id] });
            assignItems = parseAssignmentsToMaterials(courseInfo, assignmentsResponse, sectionsByCmid);
        } catch (error) {
            if (isAuthError(error)) {
                throw error;
            }
            console.warn(`mod_assign_get_assignments failed for course ${course.id}:`, error);
        }

        return [...contentItems, ...assignItems];
    }
}
