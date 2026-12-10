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

    // the start of the current minute: buckets older than the retention (default: 1 hour) are not queried
    const now = new Date(Math.floor(Date.now() / 60000) * 60000);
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
        const ended = new Promise<void>((resolve) => client.once('end', () => resolve()));
        await client.quit();
        await ended;
        const service = app.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (service) {
            await (service as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should use configuration', async () => {
        const configuredApp = new ExpressDataApplication();
        configuredApp.getConfiguration().setSourceAt('settings/fraudDetector/redis', { ...redisOptions, keyPrefix });
        configuredApp.useStrategy(ObservationStorage, RedisObservationAdapter);
        const observationStore = configuredApp.getService(ObservationStorage) as RedisObservationAdapter;
        adapters.push(observationStore);
        expect(observationStore).toBeInstanceOf(RedisObservationAdapter);
        expect(observationStore.client.options.db).toBe(15);
        expect(observationStore.client.options.keyPrefix).toBe(keyPrefix);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now }))
            .resolves.toEqual([{ subject: '10.0.0.1', count: 1 }]);
        const cache = configuredApp.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should count occurrences per subject in time window', async () => {
        const observationStore = createAdapter();
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await observationStore.add('not-found', '10.0.0.1', 2, minutesAgo(0.2));
        // same subject, same timestamp: both occurrences are counted
        await observationStore.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        await observationStore.add('not-found', '10.0.0.2', 1, minutesAgo(0.1));
        // an IPv6 address contains ":"
        await observationStore.add('not-found', '2001:db8::1', 4, minutesAgo(0.1));
        // outside of the last minute
        await observationStore.add('not-found', '10.0.0.3', 5, minutesAgo(10));
        // the end of the time window is exclusive
        await observationStore.add('not-found', '10.0.0.4', 1, now);
        // another event
        await observationStore.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(0.1));
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        expect(observations.sort((a, b) => a.subject.localeCompare(b.subject))).toEqual([
            { subject: '10.0.0.1', count: 3 },
            { subject: '10.0.0.2', count: 2 },
            { subject: '2001:db8::1', count: 4 }
        ]);
        await expect(observationStore.getObservations({ event: 'failed-sign-in', since: minutesAgo(1), until: now }))
            .resolves.toEqual([{ subject: '10.0.0.1', count: 1 }]);
    });

    it('should return empty observations for unknown event', async () => {
        const observationStore = createAdapter();
        await expect(observationStore.getObservations({ event: 'unknown', since: minutesAgo(1), until: now })).resolves.toEqual([]);
    });

    it('should include occurrences recorded now when until is omitted', async () => {
        const observationStore = createAdapter();
        // add() and getObservations() may run in the same millisecond
        for (let i = 0; i < 20; i++) {
            await observationStore.add('not-found', '10.0.0.1');
            const observations = await observationStore.getObservations({ event: 'not-found', since: new Date(Date.now() - 60000) });
            expect(observations).toEqual([{ subject: '10.0.0.1', count: i + 1 }]);
        }
    });

    it('should get observation of a subject', async () => {
        const observationStore = createAdapter();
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
        const observationStore = createAdapter();
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(0.5));
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.9', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.9', count: 0 });
        await expect(observationStore.getObservation({ event: 'unknown', subject: '10.0.0.1', since: minutesAgo(1), until: now }))
            .resolves.toEqual({ subject: '10.0.0.1', count: 0 });
    });

    it('should get observation of a subject among thousands of subjects', async () => {
        const observationStore = createAdapter();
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
        const observationStore = createAdapter();
        await expect(observationStore.add('not-found', '10.0.0.1', 0)).rejects.toThrow();
    });

    it('should prune old buckets', async () => {
        const observationStore = createAdapter({ retention: 3 * 3600000 });
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(90));
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(5));
        await observationStore.add('not-found', '10.0.0.2', 1, minutesAgo(90));
        await observationStore.add('failed-sign-in', '10.0.0.1', 1, minutesAgo(90));
        await observationStore.prune(minutesAgo(60));
        await expect(observationStore.getObservations({ event: 'not-found', since: minutesAgo(120), until: now }))
            .resolves.toEqual([{ subject: '10.0.0.1', count: 1 }]);
        expect(await client.keys(`${keyPrefix}*`)).toEqual([`${keyPrefix}not-found:${minutesAgo(5).getTime()}`]);
    });

    it('should not prune without key prefix', async () => {
        const observationStore = createAdapter({ keyPrefix: '' });
        await expect(observationStore.prune(minutesAgo(60))).rejects.toThrow();
    });

    it('should keep counters in hashes per time bucket', async () => {
        const observationStore = createAdapter();
        await observationStore.add('not-found', '10.0.0.1', 1, new Date(now.getTime() - 30000));
        await observationStore.add('not-found', '10.0.0.1', 2, new Date(now.getTime() - 29500));
        await observationStore.add('not-found', '10.0.0.2', 1, new Date(now.getTime() - 29001));
        const bucket = `${keyPrefix}not-found:${now.getTime() - 30000}`;
        expect(await client.hgetall(bucket)).toEqual({ '10.0.0.1': '3', '10.0.0.2': '1' });
        const ttl = await client.pttl(bucket);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(3600000);
    });

    it('should use bucket size and retention', async () => {
        // now is up to 60 seconds before Date.now(), so the retention keeps buckets of the last 2 minutes
        const observationStore = createAdapter({ bucketSize: 10000, retention: 120000 });
        expect(observationStore.bucketSize).toBe(10000);
        expect(observationStore.retention).toBe(120000);
        await observationStore.add('not-found', '10.0.0.1', 1, new Date(now.getTime() - 25000));
        await observationStore.add('not-found', '10.0.0.1', 1, new Date(now.getTime() - 21000));
        // both occurrences are in the bucket which starts 30 seconds ago
        expect(await client.hget(`${keyPrefix}not-found:${now.getTime() - 30000}`, '10.0.0.1')).toBe('2');
        expect(await client.pttl(`${keyPrefix}not-found:${now.getTime() - 30000}`)).toBeLessThanOrEqual(120000);
        // the edges of a time window are accurate to one bucket: [-22s, now) includes the bucket [-30s, -20s)
        await expect(observationStore.getObservation({ event: 'not-found', subject: '10.0.0.1', since: new Date(now.getTime() - 22000), until: now }))
            .resolves.toEqual({ subject: '10.0.0.1', count: 2 });
    });

    it('should validate bucket size and retention', () => {
        expect(() => createAdapter({ bucketSize: 0 })).toThrow();
        expect(() => createAdapter({ bucketSize: 10000, retention: 1000 })).toThrow();
    });

    it('should detect spikes from stored observations', async () => {
        const observationStore = createAdapter();
        // 20 clients with 1..4 not found responses in the last minute
        for (let i = 1; i <= 20; i++) {
            await observationStore.add('not-found', `10.0.1.${i}`, (i % 4) + 1, minutesAgo(0.5));
        }
        // a client scans for hidden urls, one request per second
        await Promise.all(Array.from({ length: 60 }, (_, i) => {
            return observationStore.add('not-found', '10.0.0.99', 1, new Date(now.getTime() - (i + 1) * 1000));
        }));
        const observations = await observationStore.getObservations({ event: 'not-found', since: minutesAgo(1), until: now });
        const spikes = new FraudDetectorService(app).detect(observations, { expected: 3 });
        expect(spikes).toEqual([
            expect.objectContaining({ subject: '10.0.0.99', count: 60 })
        ]);
    });

    it('should put incident of subject', async () => {
        const observationStore = createAdapter();
        await observationStore.incidents.put('not-found', '10.0.0.99', 60000);
        await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
        await expect(observationStore.incidents.exists('not-found', '10.0.0.1')).resolves.toBe(false);
        await expect(observationStore.incidents.exists('failed-sign-in', '10.0.0.99')).resolves.toBe(false);
        // another process e.g. a worker of a cluster identifies the incident
        const other = createAdapter();
        await expect(other.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
        const ttl = await client.pttl(`${keyPrefix}incident:not-found:10.0.0.99`);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(60000);
    });

    it('should expire incident after its time to live', async () => {
        const observationStore = createAdapter();
        await observationStore.incidents.put('not-found', '10.0.0.99', 100);
        await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await expect(observationStore.incidents.exists('not-found', '10.0.0.99')).resolves.toBe(false);
    });

    it('should close incident of subject', async () => {
        const observationStore = createAdapter();
        await observationStore.incidents.put('not-found', '2001:db8::1', 60000);
        await expect(observationStore.incidents.exists('not-found', '2001:db8::1')).resolves.toBe(true);
        await observationStore.incidents.close('not-found', '2001:db8::1');
        await expect(observationStore.incidents.exists('not-found', '2001:db8::1')).resolves.toBe(false);
    });

    it('should not prune incidents', async () => {
        const observationStore = createAdapter();
        // the subjects end with a number, like the buckets
        await observationStore.incidents.put('not-found', '10.0.0.1', 60000);
        await observationStore.incidents.put('not-found', 'user:1', 60000);
        await observationStore.add('not-found', '10.0.0.1', 1, minutesAgo(30));
        await observationStore.prune(new Date(Date.now() + 60000));
        expect((await client.keys(`${keyPrefix}*`)).sort()).toEqual([
            `${keyPrefix}incident:not-found:10.0.0.1`,
            `${keyPrefix}incident:not-found:user:1`
        ]);
    });

    it('should throw error for invalid time to live', async () => {
        const observationStore = createAdapter();
        await expect(observationStore.incidents.put('not-found', '10.0.0.99', 0)).rejects.toThrow();
    });
});
