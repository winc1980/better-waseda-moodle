import { sleep } from "./sleep";

/**
 * 関数が一定時間に一度しか呼び出されないようにする
 *
 * @param limit_ms - 間隔（ミリ秒）
 * @param f - 関数
 * @returns 一定時間に一度しか呼び出されないようにされた関数
 */
export function limitRate<A extends unknown[], R>(
    limit_ms: number,
    f: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
    let lastCall: number | null = null;
    let queue: Promise<void> = Promise.resolve();

    return (...args: A): Promise<R> => {
        const waitTurn = queue.then(async () => {
            if (lastCall !== null) {
                const elapsed = Date.now() - lastCall;
                if (elapsed < limit_ms) {
                    await sleep(limit_ms - elapsed);
                }
            }
            lastCall = Date.now();
        });
        queue = waitTurn.then(
            () => undefined,
            () => undefined
        );
        return waitTurn.then(() => f(...args));
    };
}
