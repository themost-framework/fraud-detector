import { Observation } from './FraudDetectorService';
import { ObservationKeyQuery, ObservationQuery, ObservationStorage } from './ObservationStorage';

declare interface Occurrence {
    timestamp: number;
    count: number;
}

/**
 * An in-memory observation adapter. Use it for testing and for single-process applications:
 * occurrences are not shared between processes and are lost on restart.
 */
export class MemoryObservationAdapter extends ObservationStorage {
    private readonly events = new Map<string, Map<string, Occurrence[]>>();

    constructor(app: any) {
        super(app);
    }

    async add(event: string, key: string, count: number = 1, timestamp: Date = new Date()): Promise<void> {
        if (!(count > 0)) {
            throw new Error('The number of occurrences must be a positive number');
        }
        let keys = this.events.get(event);
        if (keys == null) {
            keys = new Map<string, Occurrence[]>();
            this.events.set(event, keys);
        }
        let occurrences = keys.get(key);
        if (occurrences == null) {
            occurrences = [];
            keys.set(key, occurrences);
        }
        occurrences.push({ timestamp: timestamp.getTime(), count });
    }

    async getObservations(query: ObservationQuery): Promise<Observation[]> {
        const since = query.since.getTime();
        const until = query.until ? query.until.getTime() : Infinity;
        const keys = this.events.get(query.event);
        if (keys == null) {
            return [];
        }
        const results: Observation[] = [];
        for (const [key, occurrences] of keys) {
            const count = MemoryObservationAdapter.countOf(occurrences, since, until);
            if (count > 0) {
                results.push({ key, count });
            }
        }
        return results;
    }

    async getObservation(query: ObservationKeyQuery): Promise<Observation> {
        const since = query.since.getTime();
        const until = query.until ? query.until.getTime() : Infinity;
        const occurrences = this.events.get(query.event)?.get(query.key);
        return {
            key: query.key,
            count: occurrences ? MemoryObservationAdapter.countOf(occurrences, since, until) : 0
        };
    }

    private static countOf(occurrences: Occurrence[], since: number, until: number): number {
        return occurrences
            .filter((item) => item.timestamp >= since && item.timestamp < until)
            .reduce((sum, item) => sum + item.count, 0);
    }

    async prune(before: Date): Promise<void> {
        const time = before.getTime();
        for (const [event, keys] of this.events) {
            for (const [key, occurrences] of keys) {
                const remaining = occurrences.filter((item) => item.timestamp >= time);
                if (remaining.length) {
                    keys.set(key, remaining);
                } else {
                    keys.delete(key);
                }
            }
            if (keys.size === 0) {
                this.events.delete(event);
            }
        }
    }
}
