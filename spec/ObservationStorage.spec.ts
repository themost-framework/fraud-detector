import { FraudDetectorService, ObservationStorage, MemoryObservationAdapter } from '@themost/fraud-detector';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('ObservationStorage', () => {
    let app: ExpressDataApplication;
    // a fixed time for repeatable tests
    const now = new Date('2026-12-05T12:00:00Z');
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60000);

    beforeAll(() => {
        app = new ExpressDataApplication();
        app.useStrategy(ObservationStorage, MemoryObservationAdapter);
        app.useService(FraudDetectorService);
    });
    afterAll(async () => {
        const service = app.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (service) {
            await (service as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should get storage strategy', () => {
        const observationStore = app.getService(ObservationStorage);
        expect(observationStore).toBeInstanceOf(MemoryObservationAdapter);
    });

    it('should count occurrences per subject in time window', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await observationStore.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        await observationStore.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        // outside of the last minute
        await observationStore.add('not-found', '10.0.0.3', 5, minutesAgo(10));
        // another event
        await observationStore.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(0.1));
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations).toEqual([
            { subject: '10.0.0.1', count: 3 },
            { subject: '10.0.0.2', count: 1 }
        ]);
    });

    it('should return empty observations for unknown event', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await expect(observationStore.getObservations({ event: 'unknown', since: minutesAgo(1), until: now })).resolves.toEqual([]);
    });

    it('should include occurrences recorded now when until is omitted', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        // add() and getObservations() may run in the same millisecond
        for (let i = 0; i < 20; i++) {
            await observationStore.add('not-found', '10.0.0.1');
            const observations = await observationStore.getObservations({ event: 'not-found', since: new Date(Date.now() - 60000) });
            expect(observations).toEqual([{ subject: '10.0.0.1', count: i + 1 }]);
        }
    });

    it('should get observation of a subject', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await observationStore.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        // outside of the time window
        await observationStore.add('not-found', '10.0.0.1', 5, minutesAgo(10));
        await observationStore.add('not-found', '10.0.0.1', 1, now);
        // another subject and another event
        await observationStore.add('not-found', '10.0.0.2', 7, minutesAgo(0.5));
        await observationStore.add('failed-sign-in', '10.0.0.1', 9, minutesAgo(0.5));
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.1', count: 3 });
        // without until, the time window includes all occurrences since minutesAgo(1)
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.1', since: minutesAgo(1) }))
            .resolves.toEqual({ subject: '10.0.0.1', count: 4 });
    });

    it('should get empty observation of unknown subject', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.9', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.9', count: 0 });
        await expect(observationStore.getObservation({ event: 'unknown', subject: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.1', count: 0 });
    });

    it('should get observation of a subject among thousands of subjects', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        // 2000 clients with one not found response each
        await Promise.all(Array.from({ length: 2000 }, (_, i) => {
            return observationStore.add('not-found', `10.1.${Math.floor(i / 250)}.${i % 250}`, 1, minutesAgo(0.5));
        }));
        // a client with 1000 occurrences of different counts
        await Promise.all(Array.from({ length: 1000 }, (_, i) => {
            return observationStore.add('not-found', '10.0.0.99', (i % 3) + 1, new Date(now.getTime() - (i % 60 + 1) * 1000));
        }));
        // (1 + 2 + 3) * 333 + 1
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.99', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.99', count: 1999 });
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations.length).toBe(2001);
        expect(observations.find((item) => item.subject === '10.0.0.99')).toEqual({ subject: '10.0.0.99', count: 1999 });
    });

    it('should throw error for invalid number of occurrences', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await expect(observationStore.add('not-found', '10.0.0.1', 0)).rejects.toThrow();
    });

    it('should prune old occurrences', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(90));
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(5));
        await observationStore.add('not-found', '10.0.0.2', 1, minutesAgo(90));
        await observationStore.prune(minutesAgo(60));
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(120), until: now });
        expect(observations).toEqual([
            { subject: '10.0.0.1', count: 1 }
        ]);
    });

    it('should detect spikes from stored observations', async () => {
        const observationStore = new MemoryObservationAdapter(app);
        // 20 clients with 1..4 not found responses in the last minute
        for (let i = 1; i <= 20; i++) {
            await observationStore.add('not-found', `10.0.1.${i}`, (i % 4) + 1, minutesAgo(0.5));
        }
        // a client scans for hidden urls, one request per second
        for (let i = 0; i < 60; i++) {
            await observationStore.add('not-found', '10.0.0.99', 1, new Date(now.getTime() - (i + 1) * 1000));
        }
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        const spikes = app.getService(FraudDetectorService).detect(observations, { expected: 3 });
        expect(spikes.map((item) => item.subject)).toEqual(['10.0.0.99']);
        expect(spikes[0].count).toBe(60);
    });

    describe('incidents', () => {
        afterEach(() => {
            jest.useRealTimers();
        });

        it('should put incident of subject', async () => {
            const observationStore = new MemoryObservationAdapter(app);
            await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
            await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
            // another subject and another event
            await expect(observationStore.incidents.exists('not-found', '10.0.0.1')).resolves.toBe(false);
            await expect(observationStore.incidents.exists('failed-sign-in', '10.0.0.99')).resolves.toBe(false);
        });

        it('should expire incident after its time to live', async () => {
            jest.useFakeTimers({ now: now });
            const observationStore = new MemoryObservationAdapter(app);
            await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
            jest.setSystemTime(now.getTime() + 59999);
            await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
            // putting again restarts the time to live
            await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
            jest.setSystemTime(now.getTime() + 60000);
            await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
            jest.setSystemTime(now.getTime() + 59999 + 60000);
            await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(false);
        });

        it('should close incident of subject', async () => {
            const observationStore = new MemoryObservationAdapter(app);
            await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
            await observationStore.incidents.close('not-found', '10.0.0.99');
            await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(false);
            // closing an incident which is not open does nothing
            await expect(observationStore.incidents.close('unknown', '10.0.0.99')).resolves.toBeUndefined();
        });

        it('should prune expired incidents only', async () => {
            jest.useFakeTimers({ now: now });
            const observationStore = new MemoryObservationAdapter(app);
            await observationStore.incidents.put('not-found', '10.0.0.98', 1000);
            await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
            jest.setSystemTime(now.getTime() + 1000);
            await observationStore.prune(new Date(now.getTime() + 3600000));
            const expirations = (observationStore.incidents as any).expirations as Map<string, Map<string, number>>;
            expect(Array.from(expirations.get('not-found')!.keys())).toEqual(['10.0.0.99']);
        });

        it('should throw error for invalid time to live', async () => {
            const observationStore = new MemoryObservationAdapter(app);
            await expect(observationStore.incidents.put('not-found', '10.0.0.99', 0)).rejects.toThrow();
        });
    });
});
