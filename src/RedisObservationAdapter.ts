import { Redis, RedisOptions } from 'ioredis';
import { Observation } from './FraudDetectorService';
import { ObservationKeyQuery, ObservationQuery, ObservationStorage } from './ObservationStorage';

export declare interface RedisObservationAdapterOptions extends RedisOptions {
    /**
     * The size of a time bucket in milliseconds. Occurrences are counted per bucket,
     * so the edges of a time window are accurate to one bucket. Default: 1000 (1 second)
     */
    bucketSize?: number;
    /**
     * The number of milliseconds a bucket is kept after its last occurrence.
     * It is also the longest time window that can be queried. Default: 3600000 (1 hour)
     */
    retention?: number;
}

/**
 * An observation storage that keeps counters in redis by using ioredis.
 *
 * Each event has a hash per time bucket: `<event>:<bucket start>` where the fields are
 * the observed keys and the values are their counts e.g.
 * ```
 * HINCRBY fraud-detector:not-found:1796472540000 10.0.0.1 1
 * ```
 * Buckets expire automatically after `retention` milliseconds.
 *
 * Configuration: `settings/fraudDetector/redis` contains ioredis options e.g.
 * ```json
 * { "settings": { "fraudDetector": { "redis": { "host": "127.0.0.1", "port": 6379 } } } }
 * ```
 */
export class RedisObservationAdapter extends ObservationStorage {

    public readonly client: Redis;
    public readonly bucketSize: number;
    public readonly retention: number;

    constructor(app: any, options?: RedisObservationAdapterOptions) {
        super(app);
        const settings: RedisObservationAdapterOptions = Object.assign(
            { keyPrefix: 'fraud-detector:', bucketSize: 1000, retention: 3600000 },
            app && app.getConfiguration && app.getConfiguration().getSourceAt('settings/fraudDetector/redis'),
            options
        );
        const { bucketSize, retention, ...redisOptions } = settings;
        if (!(bucketSize! > 0)) {
            throw new Error('The bucket size must be a positive number');
        }
        if (!(retention! >= bucketSize!)) {
            throw new Error('The retention must be greater than or equal to the bucket size');
        }
        this.bucketSize = bucketSize!;
        this.retention = retention!;
        this.client = new Redis(redisOptions);
    }

    /**
     * Returns the name of the hash which holds the counters of an event for the bucket of the given time
     */
    private bucketOf(event: string, time: number): string {
        return `${event}:${Math.floor(time / this.bucketSize) * this.bucketSize}`;
    }

    /**
     * Returns the names of the buckets of a time window. A bucket belongs to the time window
     * when it starts before `until`, so the edges of the time window are accurate to one bucket
     */
    private bucketsOf(query: ObservationQuery): string[] {
        const now = Date.now();
        // buckets older than the retention have expired
        const since = Math.max(query.since.getTime(), now - this.retention);
        const until = query.until ? query.until.getTime() : now + 1;
        const buckets: string[] = [];
        for (let time = Math.floor(since / this.bucketSize) * this.bucketSize; time < until; time += this.bucketSize) {
            buckets.push(this.bucketOf(query.event, time));
        }
        return buckets;
    }

    async add(event: string, key: string, count: number = 1, timestamp: Date = new Date()): Promise<void> {
        if (!(count > 0)) {
            throw new Error('The number of occurrences must be a positive number');
        }
        const bucket = this.bucketOf(event, timestamp.getTime());
        const results = await this.client.multi()
            .hincrby(bucket, key, count)
            .pexpire(bucket, this.retention)
            .exec();
        const failed = results && results.find(([err]) => err != null);
        if (failed) {
            throw failed[0];
        }
    }

    async getObservation(query: ObservationKeyQuery): Promise<Observation> {
        const buckets = this.bucketsOf(query);
        const pipeline = this.client.pipeline();
        buckets.forEach((bucket) => pipeline.hget(bucket, query.key));
        const results = (await pipeline.exec()) || [];
        let count = 0;
        for (const [err, value] of results) {
            if (err) {
                throw err;
            }
            count += value ? parseInt(value as string, 10) : 0;
        }
        return { key: query.key, count };
    }

    async getObservations(query: ObservationQuery): Promise<Observation[]> {
        const buckets = this.bucketsOf(query);
        const pipeline = this.client.pipeline();
        buckets.forEach((bucket) => pipeline.hgetall(bucket));
        const results = (await pipeline.exec()) || [];
        const counts = new Map<string, number>();
        for (const [err, value] of results) {
            if (err) {
                throw err;
            }
            for (const [key, count] of Object.entries(value as Record<string, string>)) {
                counts.set(key, (counts.get(key) || 0) + parseInt(count, 10));
            }
        }
        return Array.from(counts, ([key, count]) => ({ key, count }));
    }

    async prune(before: Date): Promise<void> {
        const time = before.getTime();
        const keyPrefix = this.client.options.keyPrefix || '';
        if (keyPrefix.length === 0) {
            // without a prefix, scanning would match keys which do not belong to this adapter
            throw new Error('Pruning requires a key prefix. Set keyPrefix or rely on retention.');
        }
        let cursor = '0';
        do {
            // SCAN does not apply keyPrefix, so the prefix is added to the pattern and removed from the results
            const [next, keys] = await this.client.scan(cursor, 'MATCH', `${keyPrefix}*`, 'COUNT', 1000);
            cursor = next;
            const expired = keys
                .map((key) => key.substring(keyPrefix.length))
                .filter((bucket) => {
                    // a bucket is removed when it ends before the given time
                    const start = parseInt(bucket.substring(bucket.lastIndexOf(':') + 1), 10);
                    return Number.isFinite(start) && start + this.bucketSize <= time;
                });
            if (expired.length) {
                await this.client.unlink(...expired);
            }
        } while (cursor !== '0');
    }

    /**
     * Closes the connection to redis
     */
    async finalize(): Promise<void> {
        if (this.client.status === 'end') {
            return;
        }
        // quit() resolves when redis replies, wait until the connection is closed
        const ended = new Promise<void>((resolve) => this.client.once('end', () => resolve()));
        await this.client.quit();
        await ended;
    }
}
