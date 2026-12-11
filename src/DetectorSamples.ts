import { Duration } from './duration';
import type { ErrorObserverOptions } from './errorObserver';
import type { DetectorOptions } from './detector';

/**
 * The source of an event: the errors which are observed for it and the response of a request
 * whose subject is blocked
 */
export interface DetectSample {
    /** The name of the event e.g. not_found */
    event: string;
    /** The status codes of the errors which are occurrences of the event e.g. 404 */
    when: number | number[];
    /**
     * The expected number of occurrences per subject in the time window (λ). It configures the event
     * in FraudDetectorService, unless the event is already configured
     */
    expected?: number;
    /** The status code of a blocked request. Default: 429 */
    status?: number;
    /** The message of a blocked request. Default: "Too Many Requests" */
    message?: string;
    /**
     * How long a subject remains blocked: a number of seconds e.g. 60, or a string with a unit e.g. "1m".
     * Default: 60
     */
    retryAfter?: Duration;
    /** The time window of observations e.g. "1m". Default: 60 */
    window?: Duration;
}

export const DetectSamples: Array<DetectSample> = [
    {
        event: 'not_found',
        when: 404,
        expected: 3,
        status: 429,
        message: 'Too many requests to missing resources',
        retryAfter: '1m'
    },
    {
        event: 'forbidden',
        when: [401, 403],
        expected: 1,
        status: 429,
        message: 'Too many forbidden requests',
        retryAfter: '2m'
    },
    {
        event: 'bad_request',
        when: 400,
        expected: 1,
        status: 429,
        message: 'Too many invalid requests',
        retryAfter: '2m'
    }
];

/**
 * Converts a sample to the options of an error observer, which opens an incident for `retryAfter`
 */
export function toErrorObserverOptions(sample: DetectSample): ErrorObserverOptions {
    const { event, when, status, message, window } = sample;
    return {
        event,
        when,
        ttl: sample.retryAfter == null ? 60 : sample.retryAfter,
        window,
        status,
        message
    };
}

/**
 * Converts a sample to the options of a detector, which rejects requests of blocked subjects
 */
export function toDetectorOptions(sample: DetectSample): DetectorOptions {
    const { event, status, message } = sample;
    return {
        event,
        retryAfter: sample.retryAfter == null ? 60 : sample.retryAfter,
        status,
        message
    };
}
