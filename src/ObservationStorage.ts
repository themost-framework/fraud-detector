import { ApplicationService } from '@themost/common';
import { Observation } from './FraudDetectorService';
import { Incidents } from './Incidents';

export declare interface ObservationQuery {
    /** The name of the event e.g. "not-found", "failed-sign-in" etc */
    event: string;
    /** The start of the time window (inclusive) */
    since: Date;
    /**
     * The end of the time window (exclusive). Default: no end, which includes all occurrences up to now,
     * even those recorded in the current millisecond
     */
    until?: Date;
}

export declare interface ObservationSubjectQuery extends ObservationQuery {
    /** The observed subject e.g. a remote address */
    subject: string;
}

/**
 * An abstract storage for keeping occurrences of events per subject, and incidents of subjects
 * e.g. clients which are blocked because of a spike.
 * Each event e.g. "not-found" or "failed-sign-in" is a separate stream of occurrences.
 *
 * Register an implementation with `app.useStrategy(ObservationStorage, MyObservationStorage)`
 */
export abstract class ObservationStorage extends ApplicationService {
    protected constructor(app: any) {
        super(app);
    }

    /**
     * Records occurrences of an event for the given subject
     * @param event The name of the event
     * @param subject The observed subject e.g. a remote address
     * @param count The number of occurrences. Default: 1
     * @param timestamp The time of the occurrences. Default: now
     */
    abstract add(event: string, subject: string, count?: number, timestamp?: Date): Promise<void>;

    /**
     * Returns the number of occurrences of an event per subject in the given time window.
     * Subjects without occurrences in the time window are not included.
     * @param query The event and the time window
     */
    abstract getObservations(query: ObservationQuery): Promise<Observation[]>;

    /**
     * Returns the number of occurrences of an event for a single subject in the given time window.
     * Use it instead of `getObservations()` to check one subject e.g. the client of the current request,
     * without reading the occurrences of all subjects.
     * @param query The event, the subject and the time window
     * @returns The observation of the subject, with `count: 0` when the subject has no occurrences in the time window
     */
    abstract getObservation(query: ObservationSubjectQuery): Promise<Observation>;

    /**
     * The incidents of subjects e.g. clients which are blocked because of a spike
     */
    abstract readonly incidents: Incidents;

    /**
     * Removes occurrences older than the given time
     * @param before Occurrences with timestamp before this time are removed
     */
    abstract prune(before: Date): Promise<void>;
}
