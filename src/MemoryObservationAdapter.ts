import { Observation } from './FraudDetectorService';
import { ObservationSubjectQuery, ObservationQuery, ObservationStorage } from './ObservationStorage';
import { Incidents } from './Incidents';

declare interface Occurrence {
    timestamp: number;
    count: number;
}

/**
 * In-memory incidents, which are kept as the expiration time per event and subject
 */
export class MemoryIncidents implements Incidents {
    private readonly expirations = new Map<string, Map<string, number>>();

    async put(event: string, subject: string, ttl: number): Promise<void> {
        if (!(ttl > 0)) {
            throw new Error('The time to live must be a positive number');
        }
        let subjects = this.expirations.get(event);
        if (subjects == null) {
            subjects = new Map<string, number>();
            this.expirations.set(event, subjects);
        }
        subjects.set(subject, Date.now() + ttl);
    }

    async exists(event: string, subject: string): Promise<boolean> {
        const subjects = this.expirations.get(event);
        const expiresAt = subjects?.get(subject);
        if (expiresAt == null) {
            return false;
        }
        if (expiresAt <= Date.now()) {
            subjects!.delete(subject);
            return false;
        }
        return true;
    }

    async close(event: string, subject: string): Promise<void> {
        this.expirations.get(event)?.delete(subject);
    }

    /**
     * Removes incidents whose time to live has expired
     */
    prune(): void {
        const now = Date.now();
        for (const [event, subjects] of this.expirations) {
            for (const [subject, expiresAt] of subjects) {
                if (expiresAt <= now) {
                    subjects.delete(subject);
                }
            }
            if (subjects.size === 0) {
                this.expirations.delete(event);
            }
        }
    }
}

/**
 * An in-memory observation adapter. Use it for testing and for single-process applications:
 * occurrences are not shared between processes and are lost on restart.
 */
export class MemoryObservationAdapter extends ObservationStorage {
    private readonly events = new Map<string, Map<string, Occurrence[]>>();
    public readonly incidents = new MemoryIncidents();

    constructor(app: any) {
        super(app);
    }

    async add(event: string, subject: string, count: number = 1, timestamp: Date = new Date()): Promise<void> {
        if (!(count > 0)) {
            throw new Error('The number of occurrences must be a positive number');
        }
        let subjects = this.events.get(event);
        if (subjects == null) {
            subjects = new Map<string, Occurrence[]>();
            this.events.set(event, subjects);
        }
        let occurrences = subjects.get(subject);
        if (occurrences == null) {
            occurrences = [];
            subjects.set(subject, occurrences);
        }
        occurrences.push({ timestamp: timestamp.getTime(), count });
    }

    async getObservations(query: ObservationQuery): Promise<Observation[]> {
        const since = query.since.getTime();
        const until = query.until ? query.until.getTime() : Infinity;
        const subjects = this.events.get(query.event);
        if (subjects == null) {
            return [];
        }
        const results: Observation[] = [];
        for (const [subject, occurrences] of subjects) {
            const count = MemoryObservationAdapter.countOf(occurrences, since, until);
            if (count > 0) {
                results.push({ subject, count });
            }
        }
        return results;
    }

    async getObservation(query: ObservationSubjectQuery): Promise<Observation> {
        const since = query.since.getTime();
        const until = query.until ? query.until.getTime() : Infinity;
        const occurrences = this.events.get(query.event)?.get(query.subject);
        return {
            subject: query.subject,
            count: occurrences ? MemoryObservationAdapter.countOf(occurrences, since, until) : 0
        };
    }

    private static countOf(occurrences: Occurrence[], since: number, until: number): number {
        return occurrences
            .filter((item) => item.timestamp >= since && item.timestamp < until)
            .reduce((sum, item) => sum + item.count, 0);
    }

    /**
     * Removes occurrences older than the given time and incidents whose time to live has expired
     */
    async prune(before: Date): Promise<void> {
        this.incidents.prune();
        const time = before.getTime();
        for (const [event, subjects] of this.events) {
            for (const [subject, occurrences] of subjects) {
                const remaining = occurrences.filter((item) => item.timestamp >= time);
                if (remaining.length) {
                    subjects.set(subject, remaining);
                } else {
                    subjects.delete(subject);
                }
            }
            if (subjects.size === 0) {
                this.events.delete(event);
            }
        }
    }
}
