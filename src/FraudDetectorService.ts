import { ApplicationService } from '@themost/common';
import { poissonProbabilityGreaterOrEqual } from './poissonDistribution';
import { zeroTruncatedProbabilityGreaterOrEqual } from './zeroTruncatedPoissonDistribution';

export declare interface Observation {
    /** The key of the observed subject e.g. a remote address, a user name, an endpoint etc */
    key: string;
    /** The number of occurrences of an event (e.g. a failed request) in the observed time window */
    count: number;
}

export declare interface Spike extends Observation {
    /** The probability of getting at least `count` occurrences when `expected` occurrences are expected */
    probability: number;
}

/**
 * The configuration of an event which is checked for spikes
 */
export declare interface FraudDetectorEvent {
    /** The name of the event e.g. not-found, failed-sign-in */
    name: string;
    /** The expected number of occurrences per key in the observed time window (λ) */
    expected: number;
}

export declare interface DetectOptions {
    /**
     * The name of a configured event. The expected number of occurrences is taken from its configuration,
     * unless `expected` is also given
     */
    event?: string;
    /** The expected number of occurrences per key in the observed time window (λ). Required without `event` */
    expected?: number;
    /**
     * An observation is a spike when the probability of its count is lower than or equal to this value.
     * Keep it small because the test runs once per observation. Default: 1e-4
     */
    threshold?: number;
    /**
     * Use the zero-truncated Poisson distribution. Enable it when observations contain
     * only keys with at least one occurrence (e.g. keys collected from event logs). Default: true
     */
    zeroTruncated?: boolean;
}

/**
 * Detects spikes: keys whose number of occurrences of an event in a time window is much higher than expected.
 *
 * Events are configured in `settings/fraudDetector/events` e.g.
 * ```json
 * { "settings": { "fraudDetector": { "events": [ { "name": "not-found", "expected": 3 } ] } } }
 * ```
 */
export class FraudDetectorService extends ApplicationService {

    private readonly eventsByName = new Map<string, FraudDetectorEvent>();

    constructor(app: any) {
        super(app);
        const events: FraudDetectorEvent[] | undefined = app && app.getConfiguration &&
            app.getConfiguration().getSourceAt('settings/fraudDetector/events');
        if (events != null) {
            if (!Array.isArray(events)) {
                throw new Error('The configuration of fraud detector events must be an array');
            }
            events.forEach((event) => this.setEvent(event));
        }
    }

    /**
     * The configured events
     */
    get events(): FraudDetectorEvent[] {
        return Array.from(this.eventsByName.values());
    }

    /**
     * Returns the configuration of an event or undefined if the event is not configured
     */
    getEvent(name: string): FraudDetectorEvent | undefined {
        return this.eventsByName.get(name);
    }

    /**
     * Adds an event or replaces the configuration of an existing event with the same name
     */
    setEvent(event: FraudDetectorEvent): this {
        if (event == null || typeof event.name !== 'string' || event.name.length === 0) {
            throw new Error('The name of the event must be a non-empty string');
        }
        if (!(event.expected > 0)) {
            throw new Error(`The expected number of occurrences of event "${event.name}" must be a positive number`);
        }
        this.eventsByName.set(event.name, { ...event });
        return this;
    }

    /**
     * Removes an event and returns true if the event was configured
     */
    removeEvent(name: string): boolean {
        return this.eventsByName.delete(name);
    }

    /**
     * Returns observations whose number of occurrences in a time window is much higher than expected,
     * ordered from the least probable to the most probable.
     * @param observations The number of occurrences per key in the observed time window
     * @param options The detection options or the name of a configured event
     */
    detect(observations: Observation[], options: DetectOptions | string): Spike[] {
        const detectOptions: DetectOptions = typeof options === 'string' ? { event: options } : options;
        const { threshold = 1e-4, zeroTruncated = true } = detectOptions;
        let expected = detectOptions.expected;
        if (expected == null && detectOptions.event != null) {
            const event = this.getEvent(detectOptions.event);
            if (event == null) {
                throw new Error(`The event "${detectOptions.event}" is not configured`);
            }
            expected = event.expected;
        }
        if (!(expected! > 0)) {
            throw new Error('The expected number of occurrences must be a positive number');
        }
        const probabilityOf = zeroTruncated ? zeroTruncatedProbabilityGreaterOrEqual : poissonProbabilityGreaterOrEqual;
        return observations
            .filter((observation) => observation.count > 0 || zeroTruncated === false)
            .map((observation) => {
                // floating point rounding of 1 - P(X < k) may give a tiny negative number
                const probability = Math.max(0, Number(probabilityOf(observation.count, expected!)));
                return { ...observation, probability };
            })
            .filter((item) => item.probability <= threshold)
            .sort((a, b) => a.probability - b.probability || b.count - a.count);
    }
}
