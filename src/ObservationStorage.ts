import { ApplicationService } from '@themost/common';
import { Observation } from './FraudDetectorService';

export declare interface ObservationQuery {
    /** The name of the event e.g. "not-found", "failed-sign-in" etc */
    event: string;
    /** The start of the time window (inclusive) */
    since: Date;
    /** The end of the time window (exclusive). Default: now */
    until?: Date;
}

/**
 * An abstract storage for keeping occurrences of events per key.
 * Each event e.g. "not-found" or "failed-sign-in" is a separate stream of occurrences.
 *
 * Register an implementation with `app.useStrategy(ObservationStorage, MyObservationStorage)`
 */
export abstract class ObservationStorage extends ApplicationService {
    protected constructor(app: any) {
        super(app);
    }

    /**
     * Records occurrences of an event for the given key
     * @param event The name of the event
     * @param key The key of the observed subject e.g. a remote address
     * @param count The number of occurrences. Default: 1
     * @param timestamp The time of the occurrences. Default: now
     */
    abstract add(event: string, key: string, count?: number, timestamp?: Date): Promise<void>;

    /**
     * Returns the number of occurrences of an event per key in the given time window.
     * Keys without occurrences in the time window are not included.
     * @param query The event and the time window
     */
    abstract getObservations(query: ObservationQuery): Promise<Observation[]>;

    /**
     * Removes occurrences older than the given time
     * @param before Occurrences with timestamp before this time are removed
     */
    abstract prune(before: Date): Promise<void>;
}
