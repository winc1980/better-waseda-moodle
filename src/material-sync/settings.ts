import { MoodleCourse } from "@/common/course/provider/moodle";
import { YearTerm } from "@/common/course/timetable";
import { getSchoolYear } from "@/common/util/school-year";
import { MaterialSyncSettings } from "./types";

export const MATERIAL_SYNC_SETTINGS_KEY = "material_sync_settings";
export const MAX_BASE_DIR_LENGTH = 60;

export const DEFAULT_MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024; // 100 MiB

export const DEFAULT_EXCLUDED_EXTENSIONS = [
    ".mp4",
    ".mov",
    ".avi",
    ".mkv",
    ".webm",
    ".wmv",
    ".iso",
    ".dmg",
    ".exe",
    ".msi",
];

export const DEFAULT_MATERIAL_SYNC_SETTINGS: MaterialSyncSettings = {
    baseDir: "WasedaMoodle",
    pathTemplate: "course_section",
    conflictAction: "overwrite",
    targetCourseIds: null,
    maxFileSizeBytes: DEFAULT_MAX_FILE_SIZE_BYTES,
    excludedExtensions: [...DEFAULT_EXCLUDED_EXTENSIONS],
    downloadAuthMode: "cookie_first",
};

// eslint-disable-next-line no-control-regex
const INVALID_BASE_DIR_CHARS_REGEX = /[<>:"|?*\x00-\x1F]/;
const WINDOWS_RESERVED_NAME_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export type BaseDirValidationResult = { valid: true; normalized: string } | { valid: false; error: string };

/**
 * 保存先 baseDir の妥当性を検証し、正規化する。
 * 空文字・`..`・先頭 `/` や `\`・ドライブレター・禁止文字・予約名を拒否する。
 *
 * @param rawBaseDir - ユーザー指定のベースディレクトリ
 * @returns 検証結果
 */
export function validateBaseDir(rawBaseDir: string): BaseDirValidationResult {
    const trimmed = rawBaseDir.trim();
    if (!trimmed) {
        return { valid: false, error: "baseDir must not be empty" };
    }
    if (trimmed.startsWith("/") || trimmed.startsWith("\\")) {
        return { valid: false, error: "baseDir must be a relative path without leading slash" };
    }
    if (/^[a-zA-Z]:/.test(trimmed)) {
        return { valid: false, error: "baseDir must not include a drive letter" };
    }
    if (INVALID_BASE_DIR_CHARS_REGEX.test(trimmed)) {
        return { valid: false, error: "baseDir contains forbidden characters" };
    }

    const normalizedSlashes = trimmed.replace(/\\/g, "/").replace(/\/+$/g, "");
    const segments = normalizedSlashes.split("/");

    for (const seg of segments) {
        const s = seg.trim();
        if (!s || s === "." || s === "..") {
            return { valid: false, error: "baseDir must not contain empty segments, '.' or '..'" };
        }
        if (s.endsWith(".")) {
            return { valid: false, error: "baseDir segment must not end with '.'" };
        }
        if (WINDOWS_RESERVED_NAME_REGEX.test(s.split(".")[0])) {
            return { valid: false, error: `baseDir contains reserved name: ${s}` };
        }
    }

    const normalized = segments.map((s) => s.trim()).join("/");
    if (Array.from(normalized).length > MAX_BASE_DIR_LENGTH) {
        return { valid: false, error: `baseDir must be at most ${MAX_BASE_DIR_LENGTH} characters` };
    }

    return { valid: true, normalized };
}

/**
 * 除外拡張子リストを小文字・先頭ドット付きに正規化する。
 *
 * @param extensions - 拡張子配列
 * @returns 正規化済み配列
 */
export function normalizeExcludedExtensions(extensions: string[]): string[] {
    const set = new Set<string>();
    for (const raw of extensions) {
        const trimmed = raw.trim().toLowerCase();
        if (!trimmed) continue;
        set.add(trimmed.startsWith(".") ? trimmed : `.${trimmed}`);
    }
    return Array.from(set);
}

/**
 * storage.local から資料同期設定を読み込む。
 */
export async function getMaterialSyncSettings(): Promise<MaterialSyncSettings> {
    const stored = (await browser.storage.local.get(MATERIAL_SYNC_SETTINGS_KEY))[MATERIAL_SYNC_SETTINGS_KEY] as
        | Partial<MaterialSyncSettings>
        | undefined;

    if (!stored) {
        return {
            ...DEFAULT_MATERIAL_SYNC_SETTINGS,
            excludedExtensions: [...DEFAULT_MATERIAL_SYNC_SETTINGS.excludedExtensions],
        };
    }

    const baseDirCheck =
        typeof stored.baseDir === "string" ? validateBaseDir(stored.baseDir) : ({ valid: false } as const);

    return {
        baseDir: baseDirCheck.valid ? baseDirCheck.normalized : DEFAULT_MATERIAL_SYNC_SETTINGS.baseDir,
        pathTemplate:
            stored.pathTemplate === "course_flat" ||
            stored.pathTemplate === "course_section" ||
            stored.pathTemplate === "year_course_section"
                ? stored.pathTemplate
                : DEFAULT_MATERIAL_SYNC_SETTINGS.pathTemplate,
        conflictAction:
            stored.conflictAction === "overwrite" || stored.conflictAction === "uniquify"
                ? stored.conflictAction
                : DEFAULT_MATERIAL_SYNC_SETTINGS.conflictAction,
        targetCourseIds: Array.isArray(stored.targetCourseIds)
            ? stored.targetCourseIds.filter((id): id is number => typeof id === "number" && Number.isInteger(id))
            : null,
        maxFileSizeBytes:
            typeof stored.maxFileSizeBytes === "number" && stored.maxFileSizeBytes > 0
                ? stored.maxFileSizeBytes
                : DEFAULT_MATERIAL_SYNC_SETTINGS.maxFileSizeBytes,
        excludedExtensions: Array.isArray(stored.excludedExtensions)
            ? normalizeExcludedExtensions(stored.excludedExtensions.filter((e): e is string => typeof e === "string"))
            : [...DEFAULT_MATERIAL_SYNC_SETTINGS.excludedExtensions],
        downloadAuthMode:
            stored.downloadAuthMode === "cookie_first" ||
            stored.downloadAuthMode === "blob_only" ||
            stored.downloadAuthMode === "cookie_only"
                ? stored.downloadAuthMode
                : DEFAULT_MATERIAL_SYNC_SETTINGS.downloadAuthMode,
    };
}

/**
 * 資料同期設定を検証して storage.local に保存する。
 *
 * @param patch - 更新する設定フィールド
 * @returns 保存後の完全な設定
 */
export async function updateMaterialSyncSettings(
    patch: Partial<MaterialSyncSettings>
): Promise<MaterialSyncSettings> {
    const current = await getMaterialSyncSettings();
    let nextBaseDir = current.baseDir;

    if (patch.baseDir !== undefined) {
        const validation = validateBaseDir(patch.baseDir);
        if (!validation.valid) {
            throw new Error(validation.error);
        }
        nextBaseDir = validation.normalized;
    }

    const next: MaterialSyncSettings = {
        ...current,
        ...patch,
        baseDir: nextBaseDir,
        excludedExtensions:
            patch.excludedExtensions !== undefined
                ? normalizeExcludedExtensions(patch.excludedExtensions)
                : current.excludedExtensions,
    };

    if (next.maxFileSizeBytes <= 0 || !Number.isFinite(next.maxFileSizeBytes)) {
        throw new Error("maxFileSizeBytes must be a positive number");
    }

    await browser.storage.local.set({ [MATERIAL_SYNC_SETTINGS_KEY]: next });
    return next;
}

/**
 * 既定の対象コース（現在年度・学期の非表示でないコース）を選択する。
 *
 * @param courses - Moodleの受講コース一覧
 * @param now - 基準日時（既定は現在時刻）
 * @returns 既定の同期対象コース配列
 */
export function selectDefaultTargetCourses(courses: MoodleCourse[], now: Date = new Date()): MoodleCourse[] {
    const visibleCourses = courses.filter((course) => !course.hidden);
    const currentSchoolYear = getSchoolYear(now);
    const nowTime = now.getTime();
    const currentTerms = YearTerm.fromInterval({ start: nowTime, end: nowTime }, "semester");

    // 1. 現在年度かつ現在学期（または期間内）に該当するコースを優先
    const currentTermMatches = visibleCourses.filter((course) => {
        if (course.year !== undefined && course.year !== currentSchoolYear) {
            return false;
        }
        if (course.date) {
            const start = typeof course.date.start === "number" ? course.date.start : course.date.start.getTime();
            const end = typeof course.date.end === "number" ? course.date.end : course.date.end.getTime();
            if (start <= end) {
                const courseTerms = YearTerm.fromInterval(course.date, "semester");
                if (courseTerms.some((ct) => currentTerms.some((cur) => ct.contains(cur) || cur.contains(ct)))) {
                    return true;
                }
            }
            return false;
        }
        return course.year === currentSchoolYear;
    });

    if (currentTermMatches.length > 0) {
        return currentTermMatches;
    }

    // 2. 学期判定に一致しない場合は現在年度の非表示でないコースにフォールバック
    const currentYearMatches = visibleCourses.filter((course) => course.year === currentSchoolYear);
    if (currentYearMatches.length > 0) {
        return currentYearMatches;
    }

    return visibleCourses;
}
