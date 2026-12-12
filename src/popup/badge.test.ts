import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockAddOnConfigChangeListener = vi.fn();
const mockGetConfig = vi.fn();

vi.mock("@/common/config/config", async () => {
    const actual = await vi.importActual<typeof import("@/common/config/config")>("@/common/config/config");
    return {
        ...actual,
        addOnConfigChangeListener: (...args: unknown[]) => mockAddOnConfigChangeListener(...args),
        getConfig: (...args: unknown[]) => mockGetConfig(...args),
    };
});

vi.mock("@/common/timeline/timeline", () => ({
    fetchMoodleTimeline: vi.fn(),
}));

describe("badge alarm listener registration", () => {
    let alarmListeners: ((alarm: { name: string }) => void)[];
    let setBadgeText: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.resetModules();
        alarmListeners = [];
        setBadgeText = vi.fn();
        mockAddOnConfigChangeListener.mockReset();
        mockGetConfig.mockReset().mockReturnValue(false);

        vi.stubGlobal("browser", {
            alarms: {
                onAlarm: {
                    addListener: vi.fn((fn: (alarm: { name: string }) => void) => {
                        alarmListeners.push(fn);
                    }),
                },
                create: vi.fn(),
            },
            action: {
                setBadgeText,
                getBadgeText: vi.fn(),
                setBadgeBackgroundColor: vi.fn(),
                setBadgeTextColor: vi.fn(),
            },
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("alarms.onAlarmを同期的に1回だけ登録し、initPromise完了後にupdateBadgeを呼ぶ", async () => {
        let resolveInit!: () => void;
        const initPromise = new Promise<void>((resolve) => {
            resolveInit = resolve;
        });

        const { registerBadgeAlarmListener, initBadge } = await import("./badge");
        registerBadgeAlarmListener(initPromise);
        expect(alarmListeners).toHaveLength(1);

        // initBadge内で重複登録されない
        initBadge();
        expect(alarmListeners).toHaveLength(1);
        expect(setBadgeText).toHaveBeenCalledTimes(1);

        setBadgeText.mockClear();

        // アラーム発火時はinitPromiseの完了を待つ
        alarmListeners[0]({ name: "badge_update" });
        await Promise.resolve();
        expect(setBadgeText).not.toHaveBeenCalled();

        resolveInit();
        await initPromise;
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(setBadgeText).toHaveBeenCalledTimes(1);
    });
});
