import md5 from "md5";
import { PathTemplate, RemoteMaterialItem } from "./types";

export const MAX_SEGMENT_LENGTH = 60;
export const MAX_RELATIVE_PATH_LENGTH = 160;
const MIN_DIR_SEGMENT_LENGTH = 8;
const MAX_EXTENSION_LENGTH = 16;

// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS_REGEX = /[<>:"/\\|?*\x00-\x1F]/g;
const WINDOWS_RESERVED_NAME_REGEX = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * 文字列をコードポイント単位で安全に切り詰める。
 *
 * @param value - 対象文字列
 * @param maxLength - 最大文字数（コードポイント数）
 * @returns 切り詰めた文字列
 */
function sliceCodePoints(value: string, maxLength: number): string {
    if (maxLength <= 0) return "";
    const chars = Array.from(value);
    if (chars.length <= maxLength) return value;
    return chars.slice(0, maxLength).join("");
}

/**
 * ファイル名をベース名と拡張子に分割する。
 *
 * @param filename - ファイル名
 * @returns stemとext（先頭ドット付き、拡張子無しなら空文字）
 */
export function splitFilenameExtension(filename: string): { stem: string; ext: string } {
    const dotIndex = filename.lastIndexOf(".");
    if (dotIndex <= 0 || dotIndex === filename.length - 1) {
        return { stem: filename, ext: "" };
    }
    const ext = filename.slice(dotIndex);
    if (ext.length > MAX_EXTENSION_LENGTH) {
        return { stem: filename, ext: "" };
    }
    return {
        stem: filename.slice(0, dotIndex),
        ext,
    };
}

/**
 * 単一のパスセグメント（フォルダ名・ファイル名）を安全な文字列に正規化する。
 *
 * @param segment - 元のセグメント文字列
 * @param maxLength - 最大文字数（既定 60）
 * @param preserveExtension - 切り詰め時に拡張子を保持するか（既定 false）
 * @returns サニタイズ済みセグメント
 */
export function sanitizePathSegment(
    segment: string,
    maxLength = MAX_SEGMENT_LENGTH,
    preserveExtension = false
): string {
    let normalized = segment
        .normalize("NFC")
        .replace(FORBIDDEN_CHARS_REGEX, "_")
        .replace(/\s+/g, " ")
        .replace(/_+/g, "_")
        .replace(/^[\s.]+|[\s.]+$/g, "");

    if (!normalized || normalized === "." || normalized === "..") {
        return "unnamed";
    }

    const baseBeforeFirstDot = normalized.split(".")[0];
    if (WINDOWS_RESERVED_NAME_REGEX.test(baseBeforeFirstDot)) {
        normalized = `_${normalized}`;
    }

    if (Array.from(normalized).length > maxLength) {
        if (preserveExtension) {
            const { stem, ext } = splitFilenameExtension(normalized);
            const extLen = Array.from(ext).length;
            const availableStemLen = Math.max(1, maxLength - extLen);
            const truncatedStem = sliceCodePoints(stem, availableStemLen).replace(/[\s.]+$/g, "") || "unnamed";
            normalized = `${truncatedStem}${ext}`;
        } else {
            normalized = sliceCodePoints(normalized, maxLength).replace(/[\s.]+$/g, "") || "unnamed";
        }
    }

    // 切り詰め後に再び予約名・空文字になるケースを防ぐ
    if (!normalized || normalized === "." || normalized === "..") {
        return "unnamed";
    }
    const finalBase = normalized.split(".")[0];
    if (WINDOWS_RESERVED_NAME_REGEX.test(finalBase)) {
        normalized = sliceCodePoints(`_${normalized}`, maxLength);
    }

    return normalized;
}

export type MaterialPathOptions = {
    baseDir?: string;
    pathTemplate: PathTemplate;
    courseNameOverrides?: Readonly<Partial<Record<string, string>>>;
    maxTotalLength?: number;
};

/**
 * 科目名を解決する（CourseNameOverrides → course.name → course_{id}）。
 *
 * @param courseId - コースID
 * @param courseName - Moodle上のコース名
 * @param overrides - CourseNameOverrides マップ
 * @returns 解決された科目名
 */
export function resolveCourseName(
    courseId: number,
    courseName: string | undefined,
    overrides: Readonly<Partial<Record<string, string>>> = {}
): string {
    const override = overrides[String(courseId)]?.trim();
    if (override) {
        return override;
    }
    const rawName = courseName?.trim();
    if (rawName) {
        return rawName;
    }
    return `course_${courseId}`;
}

/**
 * 決定論的な6桁ハッシュを返す。
 *
 * @param seed - 入力文字列
 * @returns 6桁の16進ハッシュ
 */
export function deterministicShortHash(seed: string): string {
    return md5(seed).slice(0, 6);
}

/**
 * ファイル名を指定長以下に短縮し、拡張子と6桁の決定論的ハッシュを保持する。
 *
 * @param filename - サニタイズ済みファイル名
 * @param maxLength - 最大長
 * @param hashSeed - ハッシュ生成用のシード
 * @returns 短縮されたファイル名
 */
function shortenFilenameWithHash(filename: string, maxLength: number, hashSeed: string): string {
    if (Array.from(filename).length <= maxLength) {
        return filename;
    }

    const { stem, ext } = splitFilenameExtension(filename);
    const hashSuffix = `_${deterministicShortHash(hashSeed)}`;
    const extLen = Array.from(ext).length;
    const hashLen = hashSuffix.length;

    if (maxLength <= extLen + hashLen) {
        // 極端に短い場合はハッシュ+拡張子を優先
        const shortHash = hashSuffix.slice(1, Math.max(1, maxLength - extLen + 1));
        return `${shortHash}${ext}`;
    }

    const stemBudget = Math.max(1, maxLength - extLen - hashLen);
    const truncatedStem = sliceCodePoints(stem, stemBudget).replace(/[\s._]+$/g, "") || "f";
    return `${truncatedStem}${hashSuffix}${ext}`;
}

/**
 * 相対パスのサブパス（filepath）を安全なセグメント配列へ変換する。
 *
 * @param filepath - Moodle上のfilepath（例: "/slides/week1/"）
 * @returns サニタイズ済みセグメント配列
 */
export function parseSubpathSegments(filepath: string | undefined): string[] {
    if (!filepath) return [];
    return filepath
        .replace(/\\/g, "/")
        .split("/")
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part !== "." && part !== "..")
        .map((part) => sanitizePathSegment(part, MAX_SEGMENT_LENGTH, false));
}

/**
 * baseDirのセグメント配列を返す。
 *
 * @param baseDir - 保存先ベースディレクトリ
 * @returns 正規化されたセグメント配列
 */
function splitBaseDir(baseDir: string): string[] {
    return baseDir
        .replace(/\\/g, "/")
        .split("/")
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part !== "." && part !== "..");
}

/**
 * 資料の相対パスを組み立て、全体長を MAX_RELATIVE_PATH_LENGTH (160文字) 以内に収める。
 * 短縮優先順: section → course → subpath → filename（拡張子保持＋6桁ハッシュ）。
 *
 * @param item - リモート資料アイテム
 * @param options - パス組み立てオプション
 * @returns 160文字以内の相対パス
 */
export function buildMaterialRelativePath(item: RemoteMaterialItem, options: MaterialPathOptions): string {
    const maxTotalLength = options.maxTotalLength ?? MAX_RELATIVE_PATH_LENGTH;
    const baseSegments = options.baseDir ? splitBaseDir(options.baseDir) : [];

    const resolvedCourse = resolveCourseName(item.courseId, item.courseName, options.courseNameOverrides);
    let courseSegment = sanitizePathSegment(resolvedCourse, MAX_SEGMENT_LENGTH, false);

    const hasSection = options.pathTemplate === "course_section" || options.pathTemplate === "year_course_section";
    const sectionRaw = item.sectionName?.trim() || `Section_${item.sectionNumber}`;
    let sectionSegment = hasSection ? sanitizePathSegment(sectionRaw, MAX_SEGMENT_LENGTH, false) : null;

    const yearSegment =
        options.pathTemplate === "year_course_section"
            ? sanitizePathSegment(item.courseYear ? String(item.courseYear) : "unknown_year", MAX_SEGMENT_LENGTH, false)
            : null;

    let subpathSegments = parseSubpathSegments(item.filepath);
    let filenameSegment = sanitizePathSegment(item.filename, MAX_SEGMENT_LENGTH, true);

    const assemble = (): string => {
        const parts: string[] = [...baseSegments];
        if (yearSegment) parts.push(yearSegment);
        parts.push(courseSegment);
        if (sectionSegment) parts.push(sectionSegment);
        parts.push(...subpathSegments);
        parts.push(filenameSegment);
        return parts.join("/");
    };

    const currentLength = (): number => Array.from(assemble()).length;

    // 1. section を短縮
    if (sectionSegment && currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const secLen = Array.from(sectionSegment).length;
        const targetLen = Math.max(MIN_DIR_SEGMENT_LENGTH, secLen - excess);
        if (targetLen < secLen) {
            sectionSegment = sanitizePathSegment(sectionSegment, targetLen, false);
        }
    }

    // 2. course を短縮
    if (currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const courseLen = Array.from(courseSegment).length;
        const targetLen = Math.max(MIN_DIR_SEGMENT_LENGTH, courseLen - excess);
        if (targetLen < courseLen) {
            courseSegment = sanitizePathSegment(courseSegment, targetLen, false);
        }
    }

    // 3. subpath を後ろから短縮（深いネストは決定論的ハッシュへ畳み込み）
    for (let i = subpathSegments.length - 1; i >= 0 && currentLength() > maxTotalLength; i--) {
        const excess = currentLength() - maxTotalLength;
        const segLen = Array.from(subpathSegments[i]).length;
        const targetLen = Math.max(MIN_DIR_SEGMENT_LENGTH, segLen - excess);
        if (targetLen < segLen) {
            subpathSegments[i] = sanitizePathSegment(subpathSegments[i], targetLen, false);
        }
    }
    if (subpathSegments.length > 1 && currentLength() > maxTotalLength) {
        subpathSegments = [`p_${deterministicShortHash(subpathSegments.join("/"))}`];
    }

    // 4. filename を短縮（拡張子保持 + 6桁の決定論的ハッシュ）
    if (currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const fileLen = Array.from(filenameSegment).length;
        const targetLen = Math.max(8, fileLen - excess);
        filenameSegment = shortenFilenameWithHash(filenameSegment, targetLen, item.itemKey);
    }

    // 5. それでも超過する場合はサブパス・ディレクトリをさらに詰める
    if (subpathSegments.length > 0 && currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const segLen = Array.from(subpathSegments[0]).length;
        if (segLen - excess >= 1) {
            subpathSegments[0] = sanitizePathSegment(subpathSegments[0], segLen - excess, false);
        } else {
            subpathSegments = [];
        }
    }
    if (sectionSegment && currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const targetLen = Math.max(1, Array.from(sectionSegment).length - excess);
        sectionSegment = sanitizePathSegment(sectionSegment, targetLen, false);
    }
    if (currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const targetLen = Math.max(1, Array.from(courseSegment).length - excess);
        courseSegment = sanitizePathSegment(courseSegment, targetLen, false);
    }

    // 6. baseDir が極端に長い場合も含めて全体が必ず maxTotalLength 以内に収まることを保証
    if (currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const fileLen = Array.from(filenameSegment).length;
        const { ext } = splitFilenameExtension(filenameSegment);
        const minFileLen = Math.max(1, Array.from(ext).length + 1);
        const targetLen = Math.max(minFileLen, fileLen - excess);
        if (targetLen < fileLen) {
            filenameSegment = shortenFilenameWithHash(filenameSegment, targetLen, item.itemKey);
        }
    }
    while (baseSegments.length > 0 && currentLength() > maxTotalLength) {
        const excess = currentLength() - maxTotalLength;
        const lastIdx = baseSegments.length - 1;
        const lastLen = Array.from(baseSegments[lastIdx]).length;
        if (lastLen > excess && lastLen - excess >= 1) {
            baseSegments[lastIdx] = sanitizePathSegment(baseSegments[lastIdx], lastLen - excess, false);
        } else {
            baseSegments.pop();
        }
    }

    return assemble();
}

/**
 * ファイル名にサフィックスを拡張子の直前へ付与し、全体長上限を守る。
 *
 * @param relativePath - 元の相対パス
 * @param suffix - 付与するサフィックス（例: "__m12345"）
 * @param maxTotalLength - 最大文字数
 * @returns サフィックス付き相対パス
 */
function appendSuffixToPathFilename(relativePath: string, suffix: string, maxTotalLength: number): string {
    const lastSlash = relativePath.lastIndexOf("/");
    const dir = lastSlash >= 0 ? relativePath.slice(0, lastSlash) : "";
    const filename = lastSlash >= 0 ? relativePath.slice(lastSlash + 1) : relativePath;

    const { stem, ext } = splitFilenameExtension(filename);
    const dirPrefixLen = dir ? Array.from(dir).length + 1 : 0;
    const fixedLen = dirPrefixLen + Array.from(suffix).length + Array.from(ext).length;
    const stemBudget = Math.max(1, maxTotalLength - fixedLen);
    const trimmedStem = sliceCodePoints(stem, stemBudget).replace(/[\s.]+$/g, "") || "f";
    const nextFilename = `${trimmedStem}${suffix}${ext}`;

    return dir ? `${dir}/${nextFilename}` : nextFilename;
}

/**
 * 同一相対パスに重複するアイテムを決定論的に解決する（`__m{moduleId}`、なお重複する場合は連番）。
 *
 * @param items - リモート資料アイテム配列
 * @param options - パス組み立てオプション
 * @returns itemKey → 解決済み相対パス のマップ
 */
export function resolveMaterialPaths(
    items: RemoteMaterialItem[],
    options: MaterialPathOptions
): Map<string, string> {
    const maxTotalLength = options.maxTotalLength ?? MAX_RELATIVE_PATH_LENGTH;

    // 決定論的順序のため itemKey 昇順で処理
    const sorted = [...items].sort((a, b) => a.itemKey.localeCompare(b.itemKey));
    const initialEntries = sorted.map((item) => ({
        item,
        path: buildMaterialRelativePath(item, options),
    }));

    const counts = new Map<string, number>();
    for (const entry of initialEntries) {
        const lower = entry.path.toLowerCase();
        counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }

    const usedLowerPaths = new Set<string>();
    const resolved = new Map<string, string>();

    for (const entry of initialEntries) {
        const lower = entry.path.toLowerCase();
        if ((counts.get(lower) ?? 0) === 1 && !usedLowerPaths.has(lower)) {
            usedLowerPaths.add(lower);
            resolved.set(entry.item.itemKey, entry.path);
            continue;
        }

        // 重複時は __m{moduleId} を付与
        let candidate = appendSuffixToPathFilename(entry.path, `__m${entry.item.moduleId}`, maxTotalLength);
        let candidateLower = candidate.toLowerCase();

        // 同一module内でも重複する場合は連番を付与
        let seq = 2;
        while (usedLowerPaths.has(candidateLower)) {
            candidate = appendSuffixToPathFilename(entry.path, `__m${entry.item.moduleId}_${seq}`, maxTotalLength);
            candidateLower = candidate.toLowerCase();
            seq++;
        }

        usedLowerPaths.add(candidateLower);
        resolved.set(entry.item.itemKey, candidate);
    }

    return resolved;
}
