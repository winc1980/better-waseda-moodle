/**
 * 同時に複数回実行されないようにする
 *
 * @param f - 関数
 * @returns 同時に複数回実行されないようにした関数
 */
export function synchronized<T extends unknown[], R>(f: (...args: T) => Promise<R>): (...args: T) => Promise<R> {
    let tail: Promise<unknown> = Promise.resolve();
    return (...args: T): Promise<R> => {
        const result = tail.then(() => f(...args));
        tail = result.then(
            () => undefined,
            () => undefined
        );
        return result;
    };
}
