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
        const storage = app.getService(ObservationStorage);
        expect(storage).toBeInstanceOf(MemoryObservationAdapter);
    });

    it('should count occurrences per key in time window', async () => {
        const storage = new MemoryObservationAdapter(app);
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await storage.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        await storage.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        // outside of the last minute
        await storage.add('not-found', '10.0.0.3', 5, minutesAgo(10));
        // another event
        await storage.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(0.1));
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations).toEqual([
            { key: '10.0.0.1', count: 3 },
            { key: '10.0.0.2', count: 1 }
        ]);
    });

    it('should return empty observations for unknown event', async () => {
        const storage = new MemoryObservationAdapter(app);
        await expect(storage.getObservations({ event: 'unknown', since: minutesAgo(1), until: now })).resolves.toEqual([]);
    });

    it('should include occurrences recorded now when until is omitted', async () => {
        const storage = new MemoryObservationAdapter(app);
        // add() and getObservations() may run in the same millisecond
        for (let i = 0; i < 20; i++) {
            await storage.add('not-found', '10.0.0.1');
            const observations = await storage.getObservations({ event: 'not-found', since: new Date(Date.now() - 60000) });
            expect(observations).toEqual([{ key: '10.0.0.1', count: i + 1 }]);
        }
    });

    it('should get observation of a key', async () => {
        const storage = new MemoryObservationAdapter(app);
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await storage.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        // outside of the time window
        await storage.add('not-found', '10.0.0.1', 5, minutesAgo(10));
        await storage.add('not-found', '10.0.0.1', 1, now);
        // another key and another event
        await storage.add('not-found', '10.0.0.2', 7, minutesAgo(0.5));
        await storage.add('failed-sign-in', '10.0.0.1', 9, minutesAgo(0.5));
        await expect(storage.getObservation({ event: 'not-found', key: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.1', count: 3 });
        // without until, the time window includes all occurrences since minutesAgo(1)
        await expect(storage.getObservation({ event: 'not-found', key: '10.0.0.1', since: minutesAgo(1) }))
            .resolves.toEqual({ key: '10.0.0.1', count: 4 });
    });

    it('should get empty observation of unknown key', async () => {
        const storage = new MemoryObservationAdapter(app);
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(storage.getObservation({ event: 'not-found', key: '10.0.0.9', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.9', count: 0 });
        await expect(storage.getObservation({ event: 'unknown', key: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.1', count: 0 });
    });

    it('should get observation of a key among thousands of keys', async () => {
        const storage = new MemoryObservationAdapter(app);
        // 2000 clients with one not found response each
        await Promise.all(Array.from({ length: 2000 }, (_, i) => {
            return storage.add('not-found', `10.1.${Math.floor(i / 250)}.${i % 250}`, 1, minutesAgo(0.5));
        }));
        // a client with 1000 occurrences of different counts
        await Promise.all(Array.from({ length: 1000 }, (_, i) => {
            return storage.add('not-found', '10.0.0.99', (i % 3) + 1, new Date(now.getTime() - (i % 60 + 1) * 1000));
        }));
        // (1 + 2 + 3) * 333 + 1
        await expect(storage.getObservation({ event: 'not-found', key: '10.0.0.99', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.99', count: 1999 });
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations.length).toBe(2001);
        expect(observations.find((item) => item.key === '10.0.0.99')).toEqual({ key: '10.0.0.99', count: 1999 });
    });

    it('should throw error for invalid number of occurrences', async () => {
        const storage = new MemoryObservationAdapter(app);
        await expect(storage.add('not-found', '10.0.0.1', 0)).rejects.toThrow();
    });

    it('should prune old occurrences', async () => {
        const storage = new MemoryObservationAdapter(app);
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(90));
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(5));
        await storage.add('not-found', '10.0.0.2', 1, minutesAgo(90));
        await storage.prune(minutesAgo(60));
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(120), until: now });
        expect(observations).toEqual([
            { key: '10.0.0.1', count: 1 }
        ]);
    });

    it('should detect spikes from stored observations', async () => {
        const storage = new MemoryObservationAdapter(app);
        // 20 clients with 1..4 not found responses in the last minute
        for (let i = 1; i <= 20; i++) {
            await storage.add('not-found', `10.0.1.${i}`, (i % 4) + 1, minutesAgo(0.5));
        }
        // a client scans for hidden urls, one request per second
        for (let i = 0; i < 60; i++) {
            await storage.add('not-found', '10.0.0.99', 1, new Date(now.getTime() - (i + 1) * 1000));
        }
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        const spikes = app.getService(FraudDetectorService).detect(observations, { expected: 3 });
        expect(spikes.map((item) => item.key)).toEqual(['10.0.0.99']);
        expect(spikes[0].count).toBe(60);
    });
});
