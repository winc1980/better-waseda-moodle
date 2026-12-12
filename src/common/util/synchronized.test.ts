import { describe, expect, it } from "vitest";
import { synchronized } from "./synchronized";

describe("synchronized", () => {
    it("並列呼び出しを直列化し、重複実行しない", async () => {
        let active = 0;
        let maxActive = 0;
        const order: string[] = [];

        const fn = synchronized(async (label: string, delayMs: number): Promise<string> => {
            active++;
            maxActive = Math.max(maxActive, active);
            order.push(`start:${label}`);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            order.push(`end:${label}`);
            active--;
            return label;
        });

        const results = await Promise.all([fn("A", 30), fn("B", 10), fn("C", 10)]);

        expect(results).toEqual(["A", "B", "C"]);
        expect(maxActive).toBe(1);
        expect(order).toEqual(["start:A", "end:A", "start:B", "end:B", "start:C", "end:C"]);
    });

    it("例外が発生してもロックが解放され、後続の呼び出しが実行される", async () => {
        const calls: string[] = [];

        const fn = synchronized(async (shouldFail: boolean, label: string): Promise<string> => {
            calls.push(label);
            await Promise.resolve();
            if (shouldFail) {
                throw new Error(`boom:${label}`);
            }
            return `ok:${label}`;
        });

        const p1 = fn(true, "1");
        const p2 = fn(false, "2");
        const p3 = fn(false, "3");

        await expect(p1).rejects.toThrow("boom:1");
        await expect(p2).resolves.toBe("ok:2");
        await expect(p3).resolves.toBe("ok:3");
        expect(calls).toEqual(["1", "2", "3"]);
    });
});
