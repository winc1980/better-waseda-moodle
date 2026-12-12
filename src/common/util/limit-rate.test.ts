import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { limitRate } from "./limit-rate";

describe("limitRate", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-04-01T00:00:00.000Z"));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("並列呼び出しを直列キュー化し、指定間隔以上あけて発火する", async () => {
        const timestamps: number[] = [];
        const fn = limitRate(1000, async (value: number): Promise<number> => {
            timestamps.push(Date.now());
            return await Promise.resolve(value * 2);
        });

        const p1 = fn(1);
        const p2 = fn(2);
        const p3 = fn(3);

        await vi.advanceTimersByTimeAsync(0);
        expect(timestamps).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(timestamps).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(timestamps).toHaveLength(2);

        await vi.advanceTimersByTimeAsync(1000);
        expect(timestamps).toHaveLength(3);

        expect(await Promise.all([p1, p2, p3])).toEqual([2, 4, 6]);
        expect(timestamps[1] - timestamps[0]).toBeGreaterThanOrEqual(1000);
        expect(timestamps[2] - timestamps[1]).toBeGreaterThanOrEqual(1000);
    });

    it("エラー後および再帰呼び出しでもデッドロックしない", async () => {
        const events: string[] = [];
        const fn: (n: number) => Promise<string> = limitRate(1000, async (n: number): Promise<string> => {
            events.push(`call:${n}@${Date.now()}`);
            if (n === 1) {
                throw new Error("fail-1");
            }
            if (n === 2) {
                return await fn(3);
            }
            return `done:${n}`;
        });

        const p1 = fn(1);
        const p1Expectation = expect(p1).rejects.toThrow("fail-1");
        const p2 = fn(2);

        await vi.advanceTimersByTimeAsync(3000);

        await p1Expectation;
        await expect(p2).resolves.toBe("done:3");
        expect(events).toHaveLength(3);
    });
});
