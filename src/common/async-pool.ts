/**
 * Exécute un lot de tâches asynchrones avec une concurrence maximale bornée,
 * en conservant strictement l'ordre des éléments d'entrée dans le tableau retourné.
 */
export async function mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    if (items.length === 0) return [];
    const limit = Math.min(Math.max(1, Math.floor(concurrency)), items.length);
    const results = new Array<R>(items.length);
    let nextIndex = 0;

    const runWorker = async (): Promise<void> => {
        while (true) {
            const current = nextIndex++;
            if (current >= items.length) return;
            results[current] = await worker(items[current] as T, current);
        }
    };

    await Promise.all(Array.from({ length: limit }, () => runWorker()));
    return results;
}
