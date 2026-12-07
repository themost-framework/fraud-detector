import { ApplicationService } from '@themost/common';
import { SyncSeriesEventEmitter } from '@themost/events';
import { poissonProbabilityGreaterOrEqual } from './poissonDistribution';
import { zeroTruncatedProbabilityGreaterOrEqual } from './zeroTruncatedPoissonDistribution';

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
 * The configuration of an event which is checked for spikes
 */
export declare interface FraudDetectorEvent {
    /** The name of the event e.g. not-found, failed-sign-in */
    name: string;
    /** The expected number of occurrences per subject in the observed time window (λ) */
    expected: number;
}

export declare interface DetectOptions {
    /**
     * The name of a configured event. The expected number of occurrences is taken from its configuration,
     * unless `expected` is also given
     */
    event?: string;
    /** The expected number of occurrences per subject in the observed time window (λ). Required without `event` */
    expected?: number;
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
}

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
    public readonly events = new Map<string, FraudDetectorEvent>();

    /**
     * Emitted synchronously, before `detect()` returns, every time `detect()` finds at least one spike
     */
    public readonly detected = new SyncSeriesEventEmitter<DetectedEventArgs>();

    constructor(app: any) {
        super(app);
        const events: FraudDetectorEvent[] | undefined = app && app.getConfiguration &&
            app.getConfiguration().getSourceAt('settings/fraudDetector/events');
        if (events != null) {
            if (!Array.isArray(events)) {
                throw new Error('The configuration of fraud detector events must be an array');
            }
            for (const event of events) {
                if (event == null || typeof event.name !== 'string' || event.name.length === 0) {
                    throw new Error('The name of the event must be a non-empty string');
                }
                if (!(event.expected > 0)) {
                    throw new Error(`The expected number of occurrences of event "${event.name}" must be a positive number`);
                }
                this.events.set(event.name, { ...event });
            }
        }
    }

    /**
     * Returns observations whose number of occurrences in a time window is much higher than expected,
     * ordered from the least probable to the most probable. Emits `detected` when there are spikes.
     * @param observations The number of occurrences per subject in the observed time window
     * @param options The detection options or the name of a configured event
     */
    detect(observations: Observation[], options: DetectOptions | string): Spike[] {
        const detectOptions: DetectOptions = typeof options === 'string' ? { event: options } : options;
        const { threshold = 1e-4, zeroTruncated = true } = detectOptions;
        let expected = detectOptions.expected;
        if (expected == null && detectOptions.event != null) {
            const event = this.events.get(detectOptions.event);
            if (event == null) {
                throw new Error(`The event "${detectOptions.event}" is not configured`);
            }
            expected = event.expected;
        }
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
