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
