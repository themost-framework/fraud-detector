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

export declare interface DetectOptions {
    /** The expected number of occurrences per key in the observed time window (λ) */
    expected: number;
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

export class FraudDetectorService extends ApplicationService {
    constructor(app: any) {
        super(app);
    }

    /**
     * Returns observations whose number of occurrences in a time window is much higher than expected,
     * ordered from the least probable to the most probable.
     * @param observations The number of occurrences per key in the observed time window
     * @param options The detection options
     */
    detect(observations: Observation[], options: DetectOptions): Spike[] {
        const { expected, threshold = 1e-4, zeroTruncated = true } = options;
        if (!(expected > 0)) {
            throw new Error('The expected number of occurrences must be a positive number');
        }
        const probabilityOf = zeroTruncated ? zeroTruncatedProbabilityGreaterOrEqual : poissonProbabilityGreaterOrEqual;
        return observations
            .filter((observation) => observation.count > 0 || zeroTruncated === false)
            .map((observation) => {
                // floating point rounding of 1 - P(X < k) may give a tiny negative number
                const probability = Math.max(0, Number(probabilityOf(observation.count, expected)));
                return { ...observation, probability };
            })
            .filter((item) => item.probability <= threshold)
            .sort((a, b) => a.probability - b.probability || b.count - a.count);
    }
}
