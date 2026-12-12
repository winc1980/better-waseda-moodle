import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
    (globalThis as { browser?: unknown }).browser = {
        i18n: {
            getMessage: (key: string) => (key === "locale" ? "ja" : key),
        },
    };
});

import { isSameDayWithOffset } from "./TimelineEventList";

describe("isSameDayWithOffset", () => {
    const threeHoursMs = 3 * 60 * 60 * 1000;

    it("オフセット適用後に同一日となる23:00と翌日01:00を同じ日と判定する", () => {
        const d1 = new Date(2026, 3, 10, 23, 0, 0).getTime();
        const d2 = new Date(2026, 3, 11, 1, 0, 0).getTime();

        expect(isSameDayWithOffset(d1, d2, threeHoursMs)).toBe(true);
        expect(isSameDayWithOffset(d1, d2, 0)).toBe(false);
    });

    it("オフセット適用後に別日となる01:00と04:00を別日と判定する", () => {
        const d1 = new Date(2026, 3, 11, 1, 0, 0).getTime();
        const d2 = new Date(2026, 3, 11, 4, 0, 0).getTime();

        expect(isSameDayWithOffset(d1, d2, threeHoursMs)).toBe(false);
        expect(isSameDayWithOffset(d1, d2, 0)).toBe(true);
    });

    it("いずれかがundefinedの場合はfalseを返す", () => {
        const d1 = new Date(2026, 3, 11, 12, 0, 0).getTime();
        expect(isSameDayWithOffset(d1, undefined, threeHoursMs)).toBe(false);
        expect(isSameDayWithOffset(undefined, d1, threeHoursMs)).toBe(false);
    });
});
