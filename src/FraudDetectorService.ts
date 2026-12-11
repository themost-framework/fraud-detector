import { ApplicationService } from '@themost/common';
import { SyncSeriesEventEmitter } from '@themost/events';
import { poissonProbabilityGreaterOrEqual } from './poissonDistribution';
import { zeroTruncatedProbabilityGreaterOrEqual } from './zeroTruncatedPoissonDistribution';
import { Duration, toSeconds } from './duration';

export declare interface Observation {
    /** The observed subject e.g. a remote address, a user name, an endpoint etc */
    subject: string;
    /** The number of occurrences of an event (e.g. a failed request) in the observed time window */
    count: number;
}

export declare interface Spike extends Observation {
    /** The probability of getting at least `count` occurrences when `expected` occurrences are expected */
    probability: number;
}

/**
 * The configuration of an event: how its spikes are detected, which errors are its occurrences
 * and how a subject with a spike is blocked. Configure events in `settings/fraudDetector/events`.
 */
export declare interface DetectEvent {
    /** The name of the event e.g. not-found, failed-sign-in */
    name: string;
    /** The expected number of occurrences per subject in the observed time window (λ) */
    expected: number;
    /**
     * An observation is a spike when the probability of its count is lower than or equal to this value.
     * Keep it small because the test runs once per observation. Default: 1e-4
     */
    threshold?: number;
    /**
     * Use the zero-truncated Poisson distribution. Enable it when observations contain
     * only subjects with at least one occurrence (e.g. subjects collected from event logs). Default: true
     */
    zeroTruncated?: boolean;
    /**
     * The errors which are occurrences of the event, for error observers: a status code e.g. 404,
     * a list of status codes or a function which tests an error. The status code of an error is `err.statusCode` or `err.status`.
     * Error observers skip events without `when`.
     */
    when?: number | number[] | ((err: any, req: any) => boolean);
    /**
     * The time window of observations which are checked for spikes: a number of seconds e.g. 60,
     * or a string with a unit e.g. "1m". Default: 60
     */
    window?: Duration;
    /**
     * How long a subject with a spike is blocked, which is also sent as `Retry-After`:
     * a number of seconds e.g. 600, or a string with a unit e.g. "10m". Default: 60
     */
    ttl?: Duration;
    /** The status code of a blocked request. Default: 429 (Too Many Requests) */
    status?: number;
    /** The message of a blocked request. Default: "Too Many Requests" */
    message?: string;
}

/**
 * The options of `detect()`: the detection settings of an event, which are taken from a configured event,
 * or given directly with `expected`
 */
export declare interface DetectEventWithExpect extends Partial<Pick<DetectEvent, 'expected' | 'threshold' | 'zeroTruncated'>> {
    /**
     * The name of a configured event. Its settings are used, unless they are also given here
     */
    event?: string;
}

/**
 * Validates the configuration of an event and throws an error when it is not valid
 */
export function validateDetectEvent(event: DetectEvent): void {
    if (event == null || typeof event.name !== 'string' || event.name.length === 0) {
        throw new Error('The name of the event must be a non-empty string');
    }
    if (!(event.expected > 0)) {
        throw new Error(`The expected number of occurrences of event "${event.name}" must be a positive number`);
    }
    if (event.threshold != null && !(event.threshold > 0 && event.threshold < 1)) {
        throw new Error(`The threshold of event "${event.name}" must be a number between 0 and 1`);
    }
    const { when } = event;
    if (when != null && typeof when !== 'number' && typeof when !== 'function' &&
        !(Array.isArray(when) && when.every((item) => typeof item === 'number'))) {
        throw new Error(`The errors of event "${event.name}" must be a status code, a list of status codes or a function`);
    }
    if (event.window != null) {
        toSeconds(event.window, `window of event "${event.name}"`);
    }
    if (event.ttl != null) {
        toSeconds(event.ttl, `ttl of event "${event.name}"`);
    }
}

/** The default time window of observations in seconds */
const DEFAULT_WINDOW = 60;
/** The default time a subject with a spike is blocked in seconds */
const DEFAULT_TTL = 60;

/**
 * The arguments of the `detected` event which is emitted when `detect()` finds spikes
 */
export declare interface DetectedEventArgs {
    /** The name of the configured event, if `detect()` was called with one */
    event?: string;
    /** The expected number of occurrences per subject that was used (λ) */
    expected: number;
    /** The threshold that was used */
    threshold: number;
    /** The spikes, ordered from the least probable to the most probable */
    spikes: Spike[];
}

/**
 * Detects spikes: subjects whose number of occurrences of an event in a time window is much higher than expected.
 *
 * Events are configured in `settings/fraudDetector/events` e.g.
 * ```json
 * { "settings": { "fraudDetector": { "events": [ { "name": "not-found", "expected": 3 } ] } } }
 * ```
 */
export class FraudDetectorService extends ApplicationService {

    /**
     * The configured events by name
     */
    public readonly events = new Map<string, DetectEvent>();

    /**
     * Emitted synchronously, before `detect()` returns, every time `detect()` finds at least one spike
     */
    public readonly detected = new SyncSeriesEventEmitter<DetectedEventArgs>();

    constructor(app: any) {
        super(app);
        const events: DetectEvent[] | undefined = app && app.getConfiguration &&
            app.getConfiguration().getSourceAt('settings/fraudDetector/events');
        if (events != null) {
            if (!Array.isArray(events)) {
                throw new Error('The configuration of fraud detector events must be an array');
            }
            for (const event of events) {
                validateDetectEvent(event);
                this.events.set(event.name, { ...event });
            }
        }
    }

    /**
     * Returns the time a subject with a spike of an event is blocked, in seconds. Default: 60
     * @param event A configured event
     */
    ttlOf(event: DetectEvent): number {
        return toSeconds(event.ttl == null ? DEFAULT_TTL : event.ttl, `ttl of event "${event.name}"`);
    }

    /**
     * Returns the time window of the observations of an event which are checked for spikes, in seconds. Default: 60
     * @param event A configured event
     */
    windowOf(event: DetectEvent): number {
        return toSeconds(event.window == null ? DEFAULT_WINDOW : event.window, `window of event "${event.name}"`);
    }

    /**
     * Returns observations whose number of occurrences in a time window is much higher than expected,
     * ordered from the least probable to the most probable. Emits `detected` when there are spikes.
     * @param observations The number of occurrences per subject in the observed time window
     * @param options The detection options or the name of a configured event
     */
    detect(observations: Observation[], options: DetectEventWithExpect | string): Spike[] {
        const detectOptions: DetectEventWithExpect = typeof options === 'string' ? { event: options } : options;
        const event = detectOptions.event == null ? undefined : this.events.get(detectOptions.event);
        if (detectOptions.event != null && event == null && detectOptions.expected == null) {
            throw new Error(`The event "${detectOptions.event}" is not configured`);
        }
        // options given to detect() override the settings of the configured event
        const expected = detectOptions.expected ?? event?.expected;
        const threshold = detectOptions.threshold ?? event?.threshold ?? 1e-4;
        const zeroTruncated = detectOptions.zeroTruncated ?? event?.zeroTruncated ?? true;
        if (!(expected! > 0)) {
            throw new Error('The expected number of occurrences must be a positive number');
        }
        const probabilityOf = zeroTruncated ? zeroTruncatedProbabilityGreaterOrEqual : poissonProbabilityGreaterOrEqual;
        const spikes = observations
            .filter((observation) => observation.count > 0 || zeroTruncated === false)
            .map((observation) => {
                // floating point rounding of 1 - P(X < k) may give a tiny negative number
                const probability = Math.max(0, Number(probabilityOf(observation.count, expected!)));
                return { ...observation, probability };
            })
            .filter((item) => item.probability <= threshold)
            .sort((a, b) => a.probability - b.probability || b.count - a.count);
        if (spikes.length) {
            this.detected.emit({ event: detectOptions.event, expected: expected!, threshold, spikes });
        }
        return spikes;
    }
}

