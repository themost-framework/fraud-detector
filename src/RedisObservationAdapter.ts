import { randomBytes } from 'node:crypto';
import { Redis, RedisOptions } from 'ioredis';
import { Observation } from './FraudDetectorService';
import { ObservationKeyQuery, ObservationQuery, ObservationStorage } from './ObservationStorage';

export declare interface RedisObservationAdapterOptions extends RedisOptions {
    /**
     * Occurrences of a key are removed automatically when the key gets no new occurrences
     * for this number of milliseconds. Use it as a safety net when `prune()` is not called. Default: no expiration
     */
    expiresIn?: number;
}

/**
 * Returns the sum of counts of the occurrences of the sorted set KEYS[1] with score in [ARGV[1], ARGV[2]].
 * Each member is <timestamp>:<random>:<count>. Counts are summed in redis, so members are not transferred.
 */
const SUM_SCRIPT = `
local members = redis.call('ZRANGEBYSCORE', KEYS[1], ARGV[1], ARGV[2])
local sum = 0
for _, member in ipairs(members) do
    sum = sum + tonumber(string.match(member, ':(%d+)$'))
end
return sum
`;

/**
 * Removes occurrences older than ARGV[1] from the sorted set KEYS[1]
 * and removes ARGV[2] from the set of keys KEYS[2] when no occurrences are left
 */
const PRUNE_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('SREM', KEYS[2], ARGV[2])
end
return 0
`;

/**
 * Removes ARGV[1] from the set of events KEYS[2] when the set of keys KEYS[1] is empty
 */
const PRUNE_EVENT_SCRIPT = `
if redis.call('SCARD', KEYS[1]) == 0 then
    redis.call('SREM', KEYS[2], ARGV[1])
end
return 0
`;

/**
 * An observation storage that keeps occurrences in redis by using ioredis.
 *
 * Data model (all keys are prefixed with `keyPrefix`, default "fraud-detector:")
 * - `events` a set with the names of events
 * - `<event>:keys` a set with the keys that have occurrences of an event
 * - `<event>:key:<key>` a sorted set with the occurrences of an event for a key, scored by timestamp
 *
 * Configuration: `settings/fraudDetector/redis` contains ioredis options e.g.
 * ```json
 * { "settings": { "fraudDetector": { "redis": { "host": "127.0.0.1", "port": 6379 } } } }
 * ```
 */
export class RedisObservationAdapter extends ObservationStorage {

    public readonly client: Redis;
    private readonly expiresIn?: number;

    constructor(app: any, options?: RedisObservationAdapterOptions) {
        super(app);
        const settings: RedisObservationAdapterOptions = Object.assign(
            { keyPrefix: 'fraud-detector:' },
            app && app.getConfiguration && app.getConfiguration().getSourceAt('settings/fraudDetector/redis'),
            options
        );
        const { expiresIn, ...redisOptions } = settings;
        this.expiresIn = expiresIn;
        this.client = new Redis(redisOptions);
    }

    private static keysOf(event: string): string {
        return `${event}:keys`;
    }

    private static occurrencesOf(event: string, key: string): string {
        return `${event}:key:${key}`;
    }

    async add(event: string, key: string, count: number = 1, timestamp: Date = new Date()): Promise<void> {
        if (!(count > 0)) {
            throw new Error('The number of occurrences must be a positive number');
        }
        const occurrences = RedisObservationAdapter.occurrencesOf(event, key);
        const time = timestamp.getTime();
        // a unique member for each call: <timestamp>:<random>:<count>
        const member = `${time}:${randomBytes(6).toString('hex')}:${count}`;
        const transaction = this.client.multi()
            .sadd('events', event)
            .sadd(RedisObservationAdapter.keysOf(event), key)
            .zadd(occurrences, time, member);
        if (this.expiresIn != null && this.expiresIn > 0) {
            transaction.pexpire(occurrences, this.expiresIn);
        }
        const results = await transaction.exec();
        const failed = results && results.find(([err]) => err != null);
        if (failed) {
            throw failed[0];
        }
    }

    async getObservations(query: ObservationQuery): Promise<Observation[]> {
        const since = query.since.getTime();
        const until = query.until ? `(${query.until.getTime()}` : '+inf';
        const keys = await this.client.smembers(RedisObservationAdapter.keysOf(query.event));
        if (keys.length === 0) {
            return [];
        }
        const pipeline = this.client.pipeline();
        keys.forEach((key) => {
            // [since, until)
            pipeline.eval(SUM_SCRIPT, 1, RedisObservationAdapter.occurrencesOf(query.event, key), since, until);
        });
        const results = (await pipeline.exec()) || [];
        const observations: Observation[] = [];
        keys.forEach((key, index) => {
            const [err, count] = results[index];
            if (err) {
                throw err;
            }
            if ((count as number) > 0) {
                observations.push({ key, count: count as number });
            }
        });
        return observations;
    }

    async getObservation(query: ObservationKeyQuery): Promise<Observation> {
        const since = query.since.getTime();
        const until = query.until ? `(${query.until.getTime()}` : '+inf';
        const count = await this.client.eval(SUM_SCRIPT, 1,
            RedisObservationAdapter.occurrencesOf(query.event, query.key), since, until) as number;
        return { key: query.key, count };
    }

    async prune(before: Date): Promise<void> {
        const time = before.getTime();
        const events = await this.client.smembers('events');
        for (const event of events) {
            const keysOfEvent = RedisObservationAdapter.keysOf(event);
            const keys = await this.client.smembers(keysOfEvent);
            if (keys.length) {
                const pipeline = this.client.pipeline();
                keys.forEach((key) => {
                    // the script runs atomically, so a concurrent add() is never lost
                    pipeline.eval(PRUNE_SCRIPT, 2, RedisObservationAdapter.occurrencesOf(event, key), keysOfEvent, time, key);
                });
                await pipeline.exec();
            }
            await this.client.eval(PRUNE_EVENT_SCRIPT, 2, keysOfEvent, 'events', event);
        }
    }

    /**
     * Closes the connection to redis
     */
    async finalize(): Promise<void> {
        if (this.client.status !== 'end') {
            await this.client.quit();
        }
    }
}
