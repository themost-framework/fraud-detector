import { FraudDetectorService, poissonProbabilityApproximation,
    poissonProbabilityGreaterOrEqual,
    zeroTruncatedProbabilityApproximation, 
    zeroTruncatedProbabilityGreaterThan,
    zeroTruncatedProbabilityGreaterOrEqual,
    Observation, DetectedEventArgs} from '@themost/fraud-detector';
import { ExpressDataApplication } from '@themost/express';
import { round } from 'mathjs';
import { TraceUtils } from '@themost/common';
import { DataCacheStrategy } from '@themost/data';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('FraudDetectorService', () => {
    let app: ExpressDataApplication;
    beforeAll(() => {
        app = new ExpressDataApplication();
    });
    afterAll(async () => {
        const service = app.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (service) {
            await (service as DataCacheStrategyWithFinalize).finalize?.();
        }
    });
    it('should create instance', () => {
        const service = new FraudDetectorService(app);
        expect(service).toBeTruthy();
    });

    it('should calculate probability approximation', () => {
        // https://en.wikipedia.org/wiki/Poisson_distribution
        // flood per 100 years
        // k = 0
        TraceUtils.info(`poissonProbabilityApproximation(0, 1) = .368`)
        let value = poissonProbabilityApproximation(0, 1);
        expect(round(value, 3)).toBe(.368);
        // k = 1
        TraceUtils.info(`poissonProbabilityApproximation(1, 1) = .368`)
        value = poissonProbabilityApproximation(1, 1);
        expect(round(value, 3)).toBe(.368);
        // k = 2
        TraceUtils.info(`poissonProbabilityApproximation(2, 1) = .184`)
        value = poissonProbabilityApproximation(2, 1);
        expect(round(value, 3)).toBe(.184);
        // k = 2
        TraceUtils.info(`zeroTruncatedProbabilityApproximation(2, 1) = .291`)
        value = zeroTruncatedProbabilityApproximation(2, 1);
        expect(round(value, 3)).toBe(.291);
        // k = 3
        TraceUtils.info(`poissonProbabilityApproximation(3, 1) = .061`)
        value = poissonProbabilityApproximation(3, 1);
        expect(round(value, 3)).toBe(.061);
        // k = 4 floods
        TraceUtils.info(`poissonProbabilityApproximation(4, 1) = .015`)
        value = poissonProbabilityApproximation(4, 1);
        expect(round(value, 3)).toBe(.015);
        // k = 5 floods
        TraceUtils.info(`poissonProbabilityApproximation(5, 1) = .003`)
        value = poissonProbabilityApproximation(5, 1);
        expect(round(value, 3)).toBe(.003);
        // k = 6 floods
        TraceUtils.info(`poissonProbabilityApproximation(6, 1) = .0005`)
        value = poissonProbabilityApproximation(6, 1);
        expect(round(value, 4)).toBe(.0005);
    });

    it('should calculate greater than probability', () => {
        TraceUtils.info(`poissonProbabilityGreaterOrEqual(2, 1.8)`)
        let value = poissonProbabilityGreaterOrEqual(2, 1.8);
        expect(round(value, 3)).toBe(.537);
        // a service is being requested by an average of 3 users per minute
        // what's the probability to get more than 15 requests
        value = poissonProbabilityGreaterOrEqual(10, 3);
        expect(round(value, 3)).toBe(0.001);
    });

    it('should calculate probabilities for large number of occurrences', () => {
        // λ^k and k! overflow for k > 170
        const value = poissonProbabilityApproximation(500, 3);
        expect(Number.isNaN(value)).toBe(false);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1e-300);
        expect(poissonProbabilityGreaterOrEqual(500, 3)).toBeLessThan(1e-12);
    });

    it('should calculate zero truncated greater or equal probability', () => {
        // every observation has at least one occurrence
        expect(round(zeroTruncatedProbabilityGreaterOrEqual(1, 3), 10)).toBe(1);
        // P(X >= k | X > 0) = P(X >= k) / (1 - P(X = 0))
        const value = zeroTruncatedProbabilityGreaterOrEqual(15, 3);
        expect(value).toBeGreaterThan(0);
        expect(round(value / 7.06e-7, 2)).toBe(1);
        expect(zeroTruncatedProbabilityGreaterThan(14, 3)).toBeCloseTo(value, 12);
    });

    describe('404 responses per client', () => {
        // a client gets an average of 3 not found responses per minute
        const expected = 3;
        let service: FraudDetectorService;
        let observations: Observation[];
        beforeAll(() => {
            service = new FraudDetectorService(app);
            // 60 regular clients with 1..7 not found responses in the last minute
            observations = Array.from({ length: 60 }, (_, i) => ({
                subject: `10.0.1.${i + 1}`,
                count: (i % 7) + 1
            }));
            // a client gets 15 not found responses in the last minute
            observations.push({ subject: '10.0.0.66', count: 15 });
            // a client scans for hidden urls
            observations.push({ subject: '10.0.0.99', count: 500 });
        });

        it('should find clients with much more than expected 404 responses', () => {
            const results = service.detect(observations, { expected });
            expect(results.map((item) => item.subject)).toEqual(['10.0.0.99', '10.0.0.66']);
            results.forEach((item) => {
                TraceUtils.info(`client ${item.subject} got ${item.count} not found responses, probability ${item.probability}`);
                expect(Number.isNaN(item.probability)).toBe(false);
                expect(item.probability).toBeGreaterThanOrEqual(0);
                expect(item.probability).toBeLessThanOrEqual(1e-4);
            });
        });

        it('should not report clients with expected 404 responses', () => {
            const regular = observations.filter((item) => item.subject.startsWith('10.0.1.'));
            expect(service.detect(regular, { expected })).toEqual([]);
        });

        it('should use threshold', () => {
            // P(X >= 7 | X > 0) for λ = 3 is about 0.035
            const results = service.detect(observations, { expected, threshold: 0.05 });
            expect(results.some((item) => item.count === 7)).toBe(true);
            expect(results.some((item) => item.count === 6)).toBe(false);
        });

        it('should use poisson distribution', () => {
            const results = service.detect([
                { subject: '10.0.0.66', count: 15 },
                { subject: '10.0.0.67', count: 0 }
            ], { expected, zeroTruncated: false });
            expect(results.length).toBe(1);
            expect(round(results[0].probability / 6.7e-7, 2)).toBe(1);
        });

        it('should throw error for invalid expected value', () => {
            expect(() => service.detect(observations, { expected: 0 })).toThrow();
        });
    });

    describe('events', () => {

        it('should load events from configuration', async () => {
            const configuredApp = new ExpressDataApplication();
            configuredApp.getConfiguration().setSourceAt('settings/fraudDetector/events', [
                { name: 'not-found', expected: 3 },
                { name: 'failed-sign-in', expected: 1 }
            ]);
            configuredApp.useService(FraudDetectorService);
            const service = configuredApp.getService(FraudDetectorService);
            expect(Array.from(service.events.values())).toEqual([
                { name: 'not-found', expected: 3 },
                { name: 'failed-sign-in', expected: 1 }
            ]);
            expect(service.events.get('failed-sign-in')).toEqual({ name: 'failed-sign-in', expected: 1 });
            expect(service.events.get('unknown')).toBeUndefined();
            const cache = configuredApp.getConfiguration().getStrategy(DataCacheStrategy as any);
            if (cache) {
                await (cache as DataCacheStrategyWithFinalize).finalize?.();
            }
        });

        it('should have no events without configuration', () => {
            expect(new FraudDetectorService(app).events.size).toBe(0);
        });

        it('should validate configured events', async () => {
            for (const events of [
                { name: 'not-found', expected: 3 },
                [{ name: '', expected: 3 }],
                [{ name: 'not-found', expected: 0 }],
                [{ name: 'not-found' }],
                [{ name: 'not-found', expected: 3, threshold: 2 }],
                [{ name: 'not-found', expected: 3, when: '404' }],
                [{ name: 'not-found', expected: 3, ttl: 0 }],
                // a string without a unit is ambiguous: ms reads it as milliseconds
                [{ name: 'not-found', expected: 3, ttl: '600' }],
                [{ name: 'not-found', expected: 3, window: 'soon' }]
            ]) {
                const configuredApp = new ExpressDataApplication();
                configuredApp.getConfiguration().setSourceAt('settings/fraudDetector/events', events);
                expect(() => new FraudDetectorService(configuredApp)).toThrow();
                const cache = configuredApp.getConfiguration().getStrategy(DataCacheStrategy as any);
                if (cache) {
                    await (cache as DataCacheStrategyWithFinalize).finalize?.();
                }
            }
        });

        it('should detect spikes of a configured event', () => {
            const service = new FraudDetectorService(app);
            service.events.set('not-found', { name: 'not-found', expected: 3 });
            const observations = [
                { subject: '10.0.1.1', count: 2 },
                { subject: '10.0.0.66', count: 15 }
            ];
            expect(service.detect(observations, 'not-found')).toEqual(service.detect(observations, { expected: 3 }));
            expect(service.detect(observations, 'not-found').map((item) => item.subject)).toEqual(['10.0.0.66']);
            // options override the configuration of the event
            expect(service.detect(observations, { event: 'not-found', expected: 20 })).toEqual([]);
            expect(service.detect(observations, { event: 'not-found', threshold: 0.9 }).length).toBe(2);
        });

        it('should use the threshold and zeroTruncated of a configured event', () => {
            const service = new FraudDetectorService(app);
            service.events.set('not-found', { name: 'not-found', expected: 3, threshold: 0.9, zeroTruncated: false });
            const observations = [
                { subject: '10.0.1.1', count: 2 },
                { subject: '10.0.0.66', count: 15 }
            ];
            expect(service.detect(observations, 'not-found'))
                .toEqual(service.detect(observations, { expected: 3, threshold: 0.9, zeroTruncated: false }));
            // options override the configuration of the event
            expect(service.detect(observations, { event: 'not-found', threshold: 1e-4 }).map((item) => item.subject)).toEqual(['10.0.0.66']);
        });

        it('should throw error for unknown event', () => {
            const service = new FraudDetectorService(app);
            expect(() => service.detect([{ subject: '10.0.1.1', count: 2 }], 'unknown')).toThrow('The event "unknown" is not configured');
            expect(() => service.detect([{ subject: '10.0.1.1', count: 2 }], {})).toThrow();
        });
    });

    describe('detected', () => {
        const observations = [
            { subject: '10.0.1.1', count: 2 },
            { subject: '10.0.0.66', count: 15 },
            { subject: '10.0.0.99', count: 500 }
        ];

        it('should emit detected when there are spikes', () => {
            const service = new FraudDetectorService(app);
            service.events.set('not-found', { name: 'not-found', expected: 3 });
            const emitted: DetectedEventArgs[] = [];
            service.detected.subscribe((args) => emitted.push(args));
            const spikes = service.detect(observations, 'not-found');
            expect(emitted).toEqual([{ event: 'not-found', expected: 3, threshold: 1e-4, spikes }]);
            expect(emitted[0].spikes.map((item) => item.subject)).toEqual(['10.0.0.99', '10.0.0.66']);
        });

        it('should emit detected without a configured event', () => {
            const service = new FraudDetectorService(app);
            const emitted: DetectedEventArgs[] = [];
            service.detected.subscribe((args) => emitted.push(args));
            service.detect(observations, { expected: 3, threshold: 1e-6 });
            expect(emitted.length).toBe(1);
            expect(emitted[0].event).toBeUndefined();
            expect(emitted[0].threshold).toBe(1e-6);
        });

        it('should not emit detected without spikes', () => {
            const service = new FraudDetectorService(app);
            const listener = jest.fn();
            service.detected.subscribe(listener);
            service.detect([{ subject: '10.0.1.1', count: 2 }], { expected: 3 });
            service.detect([], { expected: 3 });
            expect(listener).not.toHaveBeenCalled();
        });

        it('should unsubscribe from detected', () => {
            const service = new FraudDetectorService(app);
            const listener = jest.fn();
            const subscription = service.detected.subscribe(listener);
            service.detect(observations, { expected: 3 });
            subscription.unsubscribe();
            service.detect(observations, { expected: 3 });
            expect(listener).toHaveBeenCalledTimes(1);
        });
    });
});