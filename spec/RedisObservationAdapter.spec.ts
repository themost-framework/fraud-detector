import { FraudDetectorService, ObservationStorage, RedisObservationAdapter } from '@themost/fraud-detector';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';
import { Redis } from 'ioredis';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

// requires a redis server, use REDIS_HOST and REDIS_PORT to change the default 127.0.0.1:6379
const redisOptions = {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    db: 15
};

describe('RedisObservationAdapter', () => {
    let app: ExpressDataApplication;
    // a unique prefix for each run, so tests never touch other data
    const keyPrefix = `fraud-detector-test:${Date.now()}:`;
    let adapters: RedisObservationAdapter[] = [];
    // a client without prefix for inspecting and cleaning up the data of tests
    let client: Redis;

    const now = new Date('2026-12-05T12:00:00Z');
    const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60000);

    function createAdapter(options?: any) {
        const adapter = new RedisObservationAdapter(app, { ...redisOptions, keyPrefix, ...options });
        adapters.push(adapter);
        return adapter;
    }

    beforeAll(() => {
        app = new ExpressDataApplication();
        client = new Redis(redisOptions);
    });

    afterEach(async () => {
        const keys = await client.keys(`${keyPrefix}*`);
        if (keys.length) {
            await client.del(...keys);
        }
        await Promise.all(adapters.map((adapter) => adapter.finalize()));
        adapters = [];
    });

    afterAll(async () => {
        await client.quit();
        const service = app.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (service) {
            await (service as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should use configuration', async () => {
        const configuredApp = new ExpressDataApplication();
        configuredApp.getConfiguration().setSourceAt('settings/fraudDetector/redis', { ...redisOptions, keyPrefix });
        configuredApp.useStrategy(ObservationStorage, RedisObservationAdapter);
        const storage = configuredApp.getService(ObservationStorage) as RedisObservationAdapter;
        adapters.push(storage);
        expect(storage).toBeInstanceOf(RedisObservationAdapter);
        expect(storage.client.options.db).toBe(15);
        expect(storage.client.options.keyPrefix).toBe(keyPrefix);
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now }))
            .resolves.toEqual([{ key: '10.0.0.1', count: 1 }]);
        const cache = configuredApp.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should count occurrences per key in time window', async () => {
        const storage = createAdapter();
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await storage.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        // same key, same timestamp: both occurrences are kept
        await storage.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        await storage.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        // an IPv6 address contains ":"
        await storage.add('not-found', '2001:db8::1', 4, minutesAgo(0.1));
        // outside of the last minute
        await storage.add('not-found', '10.0.0.3', 5, minutesAgo(10));
        // the end of the time window is exclusive
        await storage.add('not-found', '10.0.0.4', 1, now);
        // another event
        await storage.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(0.1));
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations.sort((a, b) => a.key.localeCompare(b.key))).toEqual([
            { key: '10.0.0.1', count: 3 },
            { key: '10.0.0.2', count: 2 },
            { key: '2001:db8::1', count: 4 }
        ]);
        await expect(storage.getObservations({ event: 'failed-sign-in', since: minutesAgo(1), until: now }))
            .resolves.toEqual([{ key: '10.0.0.1', count: 1 }]);
    });

    it('should return empty observations for unknown event', async () => {
        const storage = createAdapter();
        await expect(storage.getObservations({ event: 'unknown', since: minutesAgo(1), until: now })).resolves.toEqual([]);
    });

    it('should include occurrences recorded now when until is omitted', async () => {
        const storage = createAdapter();
        // add() and getObservations() may run in the same millisecond
        for (let i = 0; i < 20; i++) {
            await storage.add('not-found', '10.0.0.1');
            const observations = await storage.getObservations({ event: 'not-found', since: new Date(Date.now() - 60000) });
            expect(observations).toEqual([{ key: '10.0.0.1', count: i + 1 }]);
        }
    });

    it('should get observation of a key', async () => {
        const storage = createAdapter();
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
        const storage = createAdapter();
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(storage.getObservation({ event: 'not-found', key: '10.0.0.9', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.9', count: 0 });
        await expect(storage.getObservation({ event: 'unknown', key: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ key: '10.0.0.1', count: 0 });
    });

    it('should get observation of a key among thousands of keys', async () => {
        const storage = createAdapter();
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
        const storage = createAdapter();
        await expect(storage.add('not-found', '10.0.0.1', 0)).rejects.toThrow();
    });

    it('should prune old occurrences', async () => {
        const storage = createAdapter();
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(90));
        await storage.add('not-found', '10.0.0.1', 1, minutesAgo(5));
        await storage.add('not-found', '10.0.0.2', 1, minutesAgo(90));
        await storage.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(90));
        await storage.prune(minutesAgo(60));
        await expect(storage.getObservations({ event: 'not-found', since: minutesAgo(120), until: now }))
            .resolves.toEqual([{ key: '10.0.0.1', count: 1 }]);
        // keys and events without occurrences are removed
        expect(await client.smembers(`${keyPrefix}not-found:keys`)).toEqual(['10.0.0.1']);
        expect(await client.exists(`${keyPrefix}not-found:key:10.0.0.2`)).toBe(0);
        expect(await client.smembers(`${keyPrefix}events`)).toEqual(['not-found']);
        expect(await client.exists(`${keyPrefix}failed-sign-in:keys`)).toBe(0);
    });

    it('should expire occurrences', async () => {
        const storage = createAdapter({ expiresIn: 60000 });
        await storage.add('not-found', '10.0.0.1');
        const ttl = await client.pttl(`${keyPrefix}not-found:key:10.0.0.1`);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(60000);
    });

    it('should detect spikes from stored observations', async () => {
        const storage = createAdapter();
        // 20 clients with 1..4 not found responses in the last minute
        for (let i = 1; i <= 20; i++) {
            await storage.add('not-found', `10.0.1.${i}`, (i % 4) + 1, minutesAgo(0.5));
        }
        // a client scans for hidden urls, one request per second
        await Promise.all(Array.from({ length: 60 }, (_, i) => {
            return storage.add('not-found', '10.0.0.99', 1, new Date(now.getTime() - (i + 1) * 1000));
        }));
        const observations = await storage.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        const spikes = new FraudDetectorService(app).detect(observations, { expected: 3 });
        expect(spikes).toEqual([
            expect.objectContaining({ key: '10.0.0.99', count: 60 })
        ]);
    });
});
