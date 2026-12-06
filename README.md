# @themost/fraud-detector
MOST Web Framework fraud detector services

`@themost/fraud-detector` finds spikes: subjects (clients, users, endpoints etc.) whose number of events in a time window is much higher than expected. It uses the Poisson distribution to calculate how probable each count is, and reports the counts that are too improbable to be normal traffic.

Typical use cases:
- a client that gets too many `404 Not Found` responses (e.g. a scanner looking for hidden urls)
- a user with too many failed sign-in attempts
- an endpoint with too many failed requests

## Installation

```bash
npm i @themost/fraud-detector
```

## Usage

Register `FraudDetectorService` in your application:

```javascript
import { ExpressDataApplication } from '@themost/express';
import { FraudDetectorService } from '@themost/fraud-detector';

const app = new ExpressDataApplication();
app.useService(FraudDetectorService);
```

Count the events per subject in a time window (e.g. `404` responses per remote address in the last minute) and call `detect()`:

```javascript
const service = app.getService(FraudDetectorService);
const spikes = service.detect([
    { key: '10.0.1.1', count: 2 },
    { key: '10.0.1.2', count: 4 },
    { key: '10.0.0.66', count: 15 },
    { key: '10.0.0.99', count: 500 }
], {
    expected: 3 // a client gets an average of 3 not found responses per minute
});
// [
//   { key: '10.0.0.99', count: 500, probability: 2.4e-15 },
//   { key: '10.0.0.66', count: 15, probability: 7.06e-7 }
// ]
```

`detect()` returns only the observations whose probability is lower than or equal to the threshold, ordered from the least probable to the most probable. The service only reports spikes: what to do with them (log, alert, block etc.) is up to the application.

Very small probabilities are limited by floating-point precision (about `1e-15`): treat them as "practically impossible", not as exact values.

### Options

| Option | Default | Description |
|---|---|---|
| `expected` | (required) | The expected number of events per subject in the time window (λ) |
| `threshold` | `1e-4` | An observation is a spike when the probability of getting at least its count is lower than or equal to this value |
| `zeroTruncated` | `true` | Use the zero-truncated Poisson distribution. Keep it enabled when observations contain only subjects with at least one event, which is the case when they are collected from logs. Set it to `false` when observations include subjects with zero events |

## Storing observations

`ObservationStorage` is an abstract storage for occurrences of events per key. Each event (e.g. `not-found`, `failed-sign-in`) is a separate stream. Register an implementation as a strategy:

```javascript
import { ObservationStorage, MemoryObservationAdapter } from '@themost/fraud-detector';

app.useStrategy(ObservationStorage, MemoryObservationAdapter);
```

Record an occurrence when the event happens, e.g. in an express middleware:

```javascript
app.use((req, res, next) => {
    res.on('finish', () => {
        if (res.statusCode === 404) {
            app.getService(ObservationStorage).add('not-found', req.ip);
        }
    });
    next();
});
```

To check a single subject, e.g. the client of the current request, read only its observation with `getObservation()`. It does not read the occurrences of other keys, so it stays fast with thousands of clients:

```javascript
const storage = app.getService(ObservationStorage);
const observation = await storage.getObservation({
    event: 'not-found',
    key: req.ip,
    since: new Date(Date.now() - 60000) // the last minute
});
const spikes = app.getService(FraudDetectorService).detect([observation], { expected: 3 });
if (spikes.length) {
    // e.g. block the client
}
```

To check all subjects at once, e.g. in a scheduled job, read the observations of all keys with `getObservations()`:

```javascript
const observations = await storage.getObservations({
    event: 'not-found',
    since: new Date(Date.now() - 60000) // the last minute
});
const spikes = app.getService(FraudDetectorService).detect(observations, { expected: 3 });
// remove occurrences older than one hour
await storage.prune(new Date(Date.now() - 3600000));
```

| Method | Description |
|---|---|
| `add(event, key, count?, timestamp?)` | Records `count` (default: 1) occurrences of an event for a key at `timestamp` (default: now) |
| `getObservation({ event, key, since, until? })` | Returns `{ key, count }` of a single key with occurrences in `[since, until)`, with `count: 0` when there are none |
| `getObservations({ event, since, until? })` | Returns `{ key, count }` per key with occurrences in `[since, until)`. Keys without occurrences are not included |
| `prune(before)` | Removes occurrences older than `before` |

Without `until`, the time window includes all occurrences since `since`, even those recorded in the current millisecond.

`MemoryObservationAdapter` keeps occurrences in memory. Use it for testing and single-process applications: occurrences are not shared between processes and are lost on restart. For other cases, use `RedisObservationAdapter` or extend `ObservationStorage` and implement `add()`, `getObservation()`, `getObservations()` and `prune()`.

### Redis

`RedisObservationAdapter` keeps occurrences in redis by using [ioredis](https://github.com/redis/ioredis), so they are shared between processes and survive restarts.

```bash
npm i ioredis
```

```javascript
import { ObservationStorage, RedisObservationAdapter } from '@themost/fraud-detector';

app.useStrategy(ObservationStorage, RedisObservationAdapter);
```

The adapter reads [ioredis options](https://redis.github.io/ioredis/interfaces/CommonRedisOptions.html) from `settings/fraudDetector/redis` of the application configuration:

```json
{
    "settings": {
        "fraudDetector": {
            "redis": {
                "host": "127.0.0.1",
                "port": 6379,
                "db": 0,
                "keyPrefix": "fraud-detector:",
                "expiresIn": 7200000
            }
        }
    }
}
```

| Option | Default | Description |
|---|---|---|
| `keyPrefix` | `fraud-detector:` | The prefix of all redis keys used by the adapter |
| `expiresIn` | (none) | Removes the occurrences of a key when it gets no new occurrences for this number of milliseconds. A safety net for applications that do not call `prune()` |

Call `finalize()` to close the connection when the application stops.

The adapter keeps each occurrence as a member of a sorted set per event and key (`<event>:key:<key>`, scored by timestamp), the keys of each event in a set (`<event>:keys`) and the names of events in a set (`events`). `getObservation()` reads one sorted set and `getObservations()` reads the sorted sets of all keys of an event. Both sum counts inside redis with a Lua script, so occurrences are not transferred, but redis still scans the occurrences of the time window: call `prune()` regularly to keep the sorted sets small. The adapter uses a single redis connection and does not support redis cluster.

## How it works

For each observation the service calculates the probability of getting at least `count` events when `expected` events are expected, P(X ≥ count). With `expected: 3`, the default zero-truncated distribution and the default threshold:

| count | P(X ≥ count) | spike |
|---|---|---|
| 5 | 0.19 | no |
| 7 | 0.035 | no |
| 10 | 0.0012 | no |
| 15 | 7.06 × 10⁻⁷ | yes |

### Choosing the time window

Calculate `expected` and `count` for the same time window, using real counts. Do not scale a count from a short window to a longer one (e.g. 15 per minute to 900 per hour): it assumes the rate lasted for the whole window, and the Poisson distribution makes the scaled count look far more improbable than it is.

- Short windows (e.g. 1 minute) detect bursts quickly, but they are noisier.
- Long windows (e.g. 1 hour) detect small sustained increases, but a short burst is diluted in them.

Using both is a common practice.

### Choosing the threshold

The check runs once per subject per window, so a loose threshold produces false alarms. With 1,000 clients checked every minute, a threshold of `1e-4` gives about 0.1 false alarms per minute when all traffic is normal. Lower it as the number of checks grows.

### Limitations

- The Poisson distribution assumes that events are independent. When events come in bursts (e.g. a client that retries in a loop), the variance is higher than expected and the service reports more spikes.
- `expected` describes the event count, not the event rate. If the total traffic of a subject grows (e.g. a client makes 5x more requests than usual), its failed requests grow too and may be reported as a spike.

## Probability functions

The package also exports the functions that the service uses:

| Function | Description |
|---|---|
| `poissonProbabilityApproximation(k, λ)` | P(X = k) |
| `poissonProbabilityLowerThan(k, λ)` | P(X < k) |
| `poissonProbabilityLowerOrEqual(k, λ)` | P(X ≤ k) |
| `poissonProbabilityGreaterThan(k, λ)` | P(X > k) |
| `poissonProbabilityGreaterOrEqual(k, λ)` | P(X ≥ k) |
| `zeroTruncatedProbabilityApproximation(k, λ)` | P(X = k \| X > 0) |
| `zeroTruncatedProbabilityLowerThan(k, λ)` | P(X < k \| X > 0) |
| `zeroTruncatedProbabilityLowerOrEqual(k, λ)` | P(X ≤ k \| X > 0) |
| `zeroTruncatedProbabilityGreaterThan(k, λ)` | P(X > k \| X > 0) |
| `zeroTruncatedProbabilityGreaterOrEqual(k, λ)` | P(X ≥ k \| X > 0) |

```javascript
import { poissonProbabilityGreaterOrEqual } from '@themost/fraud-detector';
// a service gets an average of 3 failed requests per minute,
// what is the probability to get 15 or more failed requests?
poissonProbabilityGreaterOrEqual(15, 3); // 6.7e-7
```
