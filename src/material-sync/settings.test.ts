import { describe, expect, it, vi } from "vitest";
import type { MoodleCourse } from "@/common/course/provider/moodle";

vi.hoisted(() => {
    (globalThis as { browser?: unknown }).browser = {
        i18n: {
            getMessage: (key: string) => (key === "locale" ? "ja" : key),
        },
    };
});

import { MAX_BASE_DIR_LENGTH, selectDefaultTargetCourses, validateBaseDir } from "./settings";

describe("material-sync settings", () => {
    it("baseDir の不正値（空・..・先頭/・ドライブレター・禁止文字・予約名・長さ上限超過）を拒否する", () => {
        expect(validateBaseDir("WasedaMoodle")).toEqual({ valid: true, normalized: "WasedaMoodle" });
        expect(validateBaseDir("Waseda/Materials/")).toEqual({ valid: true, normalized: "Waseda/Materials" });
        expect(validateBaseDir("a".repeat(MAX_BASE_DIR_LENGTH)).valid).toBe(true);

        expect(validateBaseDir("").valid).toBe(false);
        expect(validateBaseDir("   ").valid).toBe(false);
        expect(validateBaseDir("../outside").valid).toBe(false);
        expect(validateBaseDir("a/../b").valid).toBe(false);
        expect(validateBaseDir("/abs/path").valid).toBe(false);
        expect(validateBaseDir("\\abs\\path").valid).toBe(false);
        expect(validateBaseDir("C:/WasedaMoodle").valid).toBe(false);
        expect(validateBaseDir("bad:name").valid).toBe(false);
        expect(validateBaseDir("CON").valid).toBe(false);
        expect(validateBaseDir("a".repeat(MAX_BASE_DIR_LENGTH + 1)).valid).toBe(false);
    });

    it("既定対象コースは現在年度・学期の非表示でないコースを抽出する", () => {
        const now = new Date(2026, 4, 15); // 2026年5月（2026年度 春学期）
        const courses: MoodleCourse[] = [
            {
                id: 1,
                wasedaId: "A",
                name: "2026春・表示",
                date: { start: new Date(2026, 3, 1).getTime(), end: new Date(2026, 6, 31).getTime() },
                moodleUrl: undefined,
                courseImageUrl: undefined,
                year: 2026,
                hidden: false,
            },
            {
                id: 2,
                wasedaId: "B",
                name: "2026春・非表示",
                date: { start: new Date(2026, 3, 1).getTime(), end: new Date(2026, 6, 31).getTime() },
                moodleUrl: undefined,
                courseImageUrl: undefined,
                year: 2026,
                hidden: true,
            },
            {
                id: 3,
                wasedaId: "C",
                name: "2025春・過去年度",
                date: { start: new Date(2025, 3, 1).getTime(), end: new Date(2025, 6, 31).getTime() },
                moodleUrl: undefined,
                courseImageUrl: undefined,
                year: 2025,
                hidden: false,
            },
            {
                id: 4,
                wasedaId: "D",
                name: "2026秋・別学期",
                date: { start: new Date(2026, 9, 1).getTime(), end: new Date(2027, 0, 31).getTime() },
                moodleUrl: undefined,
                courseImageUrl: undefined,
                year: 2026,
                hidden: false,
            },
        ];

        const selected = selectDefaultTargetCourses(courses, now);
        expect(selected.map((c) => c.id)).toEqual([1]);
    });
});
