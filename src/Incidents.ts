/**
 * Incidents of subjects per event e.g. a client which is blocked because of a spike of not found responses.
 * An incident stays open for its time to live, unless it is closed before.
 * Incidents are shared through the storage, so every process (e.g. the workers of a cluster) can identify them.
 */
export declare interface Incidents {
    /**
     * Opens an incident of a subject for an event. Putting an open incident again restarts its time to live
     * @param event The name of the event
     * @param subject The subject e.g. a remote address
     * @param ttl The number of milliseconds the incident remains open
     */
    put(event: string, subject: string, ttl: number): Promise<void>;

    /**
     * Returns true if the subject has an open incident for an event, whose time to live has not expired
     * @param event The name of the event
     * @param subject The subject e.g. a remote address
     */
    exists(event: string, subject: string): Promise<boolean>;

    /**
     * Closes the incident of a subject for an event e.g. to unblock a client before its time to live expires.
     * Closing an incident which is not open does nothing
     * @param event The name of the event
     * @param subject The subject e.g. a remote address
     */
    close(event: string, subject: string): Promise<void>;
}
