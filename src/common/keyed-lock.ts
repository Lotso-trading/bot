interface KeyedLockEntry {
    queue: Promise<void>;
    refs: number;
}

/**
 * Verrou par clé avec comptage de références (sérialise un même conditionId tout en
 * permettant le parallélisme complet entre marchés distincts et libération mémoire automatique).
 */
export class KeyedLocks {
    private readonly locks = new Map<string, KeyedLockEntry>();

    get size(): number {
        return this.locks.size;
    }

    async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const entry = this.locks.get(key) ?? { queue: Promise.resolve(), refs: 0 };
        entry.refs += 1;
        this.locks.set(key, entry);

        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const prevQueue = entry.queue;
        entry.queue = prevQueue.then(
            () => gate,
            () => gate
        );

        await prevQueue;
        try {
            return await fn();
        } finally {
            release();
            const current = this.locks.get(key);
            if (current) {
                current.refs -= 1;
                if (current.refs <= 0) {
                    this.locks.delete(key);
                }
            }
        }
    }
}
