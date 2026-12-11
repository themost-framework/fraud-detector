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
    { subject: '10.0.1.1', count: 2 },
    { subject: '10.0.1.2', count: 4 },
    { subject: '10.0.0.66', count: 15 },
    { subject: '10.0.0.99', count: 500 }
], {
    expected: 3 // a client gets an average of 3 not found responses per minute
});
// [
//   { subject: '10.0.0.99', count: 500, probability: 2.4e-15 },
//   { subject: '10.0.0.66', count: 15, probability: 7.06e-7 }
// ]
```

`detect()` returns only the observations whose probability is lower than or equal to the threshold, ordered from the least probable to the most probable. The service only reports spikes: what to do with them (log, alert, block etc.) is up to the application.

Very small probabilities are limited by floating-point precision (about `1e-15`): treat them as "practically impossible", not as exact values.

### Events

Configure the events you check, with their expected number of occurrences per subject in the time window, in `settings/fraudDetector/events` of the application configuration:

```json
{
    "settings": {
        "fraudDetector": {
            "events": [
                { "name": "not-found", "expected": 3 },
                { "name": "failed-sign-in", "expected": 1, "threshold": 1e-6 }
            ]
        }
    }
}
```

An event (`DetectEvent`) has a `name`, an `expected` number of occurrences and, optionally, its own `threshold` and `zeroTruncated` (see [Options](#options)).

Then pass the name of the event to `detect()` instead of `expected`:

```javascript
const spikes = service.detect(observations, 'not-found');
// or with other options
const spikes = service.detect(observations, { event: 'not-found', threshold: 1e-6 });
```

`events` is a read-only `Map` of the configured events by name. Use it to read or change events at runtime:

```javascript
service.events.get('not-found'); // { name: 'not-found', expected: 3 }
service.events.set('failed-sign-in', { name: 'failed-sign-in', expected: 2 });
```

`detect()` throws an error for an event that is not configured.

### Detected

`detected` is a [`SyncSeriesEventEmitter`](https://github.com/themost-framework/events) of `@themost/events`, which is emitted every time `detect()` finds at least one spike. Subscribe to it once to handle spikes in one place, wherever `detect()` is called:

```javascript
const service = app.getService(FraudDetectorService);
const subscription = service.detected.subscribe(({ event, expected, threshold, spikes }) => {
    if (event === 'not-found') {
        spikes.forEach((spike) => blockClient(spike.subject));
    }
});
// stop handling spikes
subscription.unsubscribe();
```

| Property | Description |
|---|---|
| `event` | The name of the configured event, if `detect()` was called with one |
| `expected` | The expected number of occurrences per subject that was used |
| `threshold` | The threshold that was used |
| `spikes` | The spikes, ordered from the least probable to the most probable |

Listeners run synchronously, one after the other, before `detect()` returns. An error thrown by a listener is thrown by `detect()`. Start asynchronous work (e.g. sending an alert) inside a listener without awaiting it, and handle its errors there.

### Options

The options of `detect()` (`DetectEventWithExpect`) are the settings of an event without its name, plus the name of a configured `event`. Options given to `detect()` override the settings of the configured event.

| Option | Default | Description |
|---|---|---|
| `event` | | The name of a configured event. `expected`, `threshold` and `zeroTruncated` are taken from its configuration, unless they are also given |
| `expected` | (required without `event`) | The expected number of events per subject in the time window (λ) |
| `threshold` | `1e-4` | An observation is a spike when the probability of getting at least its count is lower than or equal to this value |
| `zeroTruncated` | `true` | Use the zero-truncated Poisson distribution. Keep it enabled when observations contain only subjects with at least one event, which is the case when they are collected from logs. Set it to `false` when observations include subjects with zero events |

## Storing observations

`ObservationStorage` is an abstract storage for occurrences of events per subject. Each event (e.g. `not-found`, `failed-sign-in`) is a separate stream. Register an implementation as a strategy:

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

To check a single subject, e.g. the client of the current request, read only its observation with `getObservation()`. It does not read the occurrences of other subjects, so it stays fast with thousands of clients:

```javascript
const observationStore = app.getService(ObservationStorage);
const observation = await observationStore.getObservation({
    event: 'not-found',
    subject: req.ip,
    since: new Date(Date.now() - 60000) // the last minute
});
const spikes = app.getService(FraudDetectorService).detect([observation], 'not-found');
if (spikes.length) {
    // e.g. block the client, or handle spikes in a subscriber of detected
}
```

To check all subjects at once, e.g. in a scheduled job, read the observations of all subjects with `getObservations()`:

```javascript
const observations = await observationStore.getObservations({
    event: 'not-found',
    since: new Date(Date.now() - 60000) // the last minute
});
const spikes = app.getService(FraudDetectorService).detect(observations, 'not-found');
// remove occurrences older than one hour
await observationStore.prune(new Date(Date.now() - 3600000));
```

| Method | Description |
|---|---|
| `add(event, subject, count?, timestamp?)` | Records `count` (default: 1) occurrences of an event for a subject at `timestamp` (default: now) |
| `getObservation({ event, subject, since, until? })` | Returns `{ subject, count }` of a single subject with occurrences in `[since, until)`, with `count: 0` when there are none |
| `getObservations({ event, since, until? })` | Returns `{ subject, count }` per subject with occurrences in `[since, until)`. Subjects without occurrences are not included |
| `prune(before)` | Removes occurrences older than `before` |
| `incidents` | The incidents of subjects, see below |

### Incidents

An incident is opened for a subject that the application has decided to act on, e.g. a client which is blocked because of a spike. `observationStore.incidents` keeps them in the observationStore, so every process (e.g. the workers of a cluster behind a load balancer) can identify them. An incident stays open for its time to live, unless it is closed before:

| Method | Description |
|---|---|
| `incidents.put(event, subject, ttl)` | Opens an incident of a subject for an event for `ttl` milliseconds. Putting it again restarts its time to live |
| `incidents.exists(event, subject)` | Returns `true` if the subject has an open incident for the event, whose time to live has not expired |
| `incidents.close(event, subject)` | Closes the incident of a subject before its time to live expires |

```javascript
const observationStore = app.getService(ObservationStorage);
// block a client with a spike of not found responses for 10 minutes
const spikes = app.getService(FraudDetectorService).detect([observation], 'not-found');
if (spikes.length) {
    await observationStore.incidents.put('not-found', req.ip, 600000);
}
// unblock a client
await observationStore.incidents.close('not-found', '10.0.0.99');
```

Call `incidents.put()` after `detect()` and await it, as above. A listener of `detected` runs synchronously, so a request that follows immediately may not see an incident put inside the listener yet.

### Detectors

`detector()` returns an express request handler which rejects the requests of subjects with an open incident for an event. Use it after the middleware of the data application: the handler gets `ObservationStorage` from the application of the request context (`req.context.application`).

```javascript
import { detector } from '@themost/fraud-detector';

app.use(dataApp.middleware(app));
// reject clients with an open not found incident
app.use(detector({ event: 'not-found', retryAfter: '10m' }));
// reject users with an open failed sign-in incident
app.use(detector({
    event: 'failed-sign-in',
    subject: (req) => req.context.user && req.context.user.name,
    status: 403,
    message: 'Forbidden'
}));
```

| Option | Default | Description |
|---|---|---|
| `event` | (required) | The name of the event whose incidents are validated |
| `subject` | `(req) => req.ip` | Returns the subject of a request. Requests without a subject are not validated |
| `status` | `429` | The status code of a rejected request |
| `message` | `Too Many Requests` | The message of a rejected request |
| `retryAfter` | (none) | The time to send as `Retry-After` header of a rejected request, a [duration](#durations) e.g. `'10m'` |

A rejected request is passed to the error handlers of the application as an `HttpError` of `@themost/common`, so it gets the same response format as other errors. Use one fraud detector per event.

### Error observers

`errorObserver()` returns an express error handler which records errors of an event, e.g. 404 errors, and opens an incident for the subject of the request when its observation is a spike. Detectors then reject the following requests of the subject. Use it after the middleware of the data application and before the error handler which sends the response: the handler gets `ObservationStorage` and `FraudDetectorService` from the application of the request context, and the event must be configured in `settings/fraudDetector/events`.

```javascript
import { HttpError } from '@themost/common';
import { detector, errorObserver } from '@themost/fraud-detector';

app.use(dataApp.middleware(app));
app.use(detector({ event: 'not-found' }));
// ... routes ...
app.use((req, res, next) => next(new HttpError(404)));
// record 404 errors and block clients with a spike for 10 minutes
app.use(errorObserver({ event: 'not-found', when: 404, ttl: '10m' }));
// record 401 and 403 errors of signed-in users
app.use(errorObserver({
    event: 'forbidden',
    when: [401, 403],
    ttl: '10m',
    subject: (req) => req.context.user && req.context.user.name
}));
// send errors
app.use((err, req, res, next) => {
    res.status(err.statusCode || 500).send(err.message);
});
```

| Option | Default | Description |
|---|---|---|
| `event` | (required) | The name of the event to observe |
| `when` | (required) | The errors to observe: a status code, a list of status codes or a function `(err, req) => boolean`. The status code of an error is `err.statusCode` or `err.status` |
| `ttl` | (required) | The time to live of an opened incident, a [duration](#durations) e.g. `'10m'` |
| `subject` | `(req) => req.ip` | Returns the subject of a request. Errors of requests without a subject are not observed |
| `window` | `60` | The time window of occurrences which are checked for a spike, a [duration](#durations) e.g. `'1m'` |
| `status` | `429` | The status code of the request which opens an incident |
| `message` | `Too Many Requests` | The message of the request which opens an incident |

The error of the request which opens an incident is replaced by an `HttpError` with `status` and `message`, and a `Retry-After` header of `ttl` in seconds. Other errors, observed or not, are passed to the next error handler as they are. Use one error observer per event.

To observe many events with one handler, pass a list of the same options to `errorObservers()`:

```javascript
import { errorObservers } from '@themost/fraud-detector';

app.use(errorObservers([
    { event: 'not-found', when: 404, ttl: '10m' },
    { event: 'forbidden', when: [401, 403], ttl: '10m', status: 403, message: 'Forbidden' }
]));
```

Every observer, in the given order, checks the original error of the request, so an error may be recorded for more than one event. When more than one observer opens an incident for the same request, the error and the `Retry-After` header of the first one are used.

Without `until`, the time window includes all occurrences since `since`, even those recorded in the current millisecond.

`MemoryObservationAdapter` keeps occurrences and incidents in memory. Use it for testing and single-process applications: occurrences are not shared between processes and are lost on restart. For other cases, use `RedisObservationAdapter` or extend `ObservationStorage` and implement `add()`, `getObservation()`, `getObservations()` and `prune()`, and provide `incidents`, an object that implements the `Incidents` interface (`put()`, `exists()` and `close()`).

### Durations

The time options of detectors and error observers (`retryAfter`, `ttl` and `window`) take a number of seconds, e.g. `600`, or a string with a unit of the [ms](https://github.com/vercel/ms) package, e.g. `'90s'`, `'10m'`, `'2h'` or `'1d'`. A string without a unit, e.g. `'600'`, throws an error: `ms` reads it as milliseconds, while a number means seconds.

### Redis

`RedisObservationAdapter` keeps counters in redis by using [ioredis](https://github.com/redis/ioredis), so they are shared between processes and survive restarts.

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
                "bucketSize": 1000,
                "retention": 3600000
            }
        }
    }
}
```

| Option | Default | Description |
|---|---|---|
| `keyPrefix` | `fraud-detector:` | The prefix of all redis keys used by the adapter. Use a prefix which is not used by other data: `prune()` removes keys under it |
| `bucketSize` | `1000` | The size of a time bucket in milliseconds. The edges of a time window are accurate to one bucket |
| `retention` | `3600000` | The number of milliseconds a bucket is kept after its last occurrence. It is also the longest time window that can be queried |

Call `finalize()` to close the connection when the application stops.

#### How it stores counters

Each event has one redis hash per time bucket, named `<event>:<bucket start>`. The fields of the hash are the observed subjects and the values are their counts:

```
HINCRBY fraud-detector:not-found:1796472540000 10.0.0.1 1
PEXPIRE fraud-detector:not-found:1796472540000 3600000
```

- `add()` increments the counter of the subject in the bucket of the timestamp and sets the expiration of the bucket.
- `getObservation()` reads the counter of the subject from each bucket of the time window (`HGET`) and sums them.
- `getObservations()` reads all counters of each bucket of the time window (`HGETALL`) and sums them per subject.
- Buckets expire `retention` milliseconds after their last occurrence, so calling `prune()` is optional. `prune()` scans the keys under `keyPrefix` and removes buckets that end before the given time.
- An incident is a key named `incident:<event>:<subject>`, which expires after its time to live (`SET ... PX <ttl>`). `incidents.exists()` checks that the key exists (`EXISTS`) and `incidents.close()` removes it. `prune()` does not remove incidents. Avoid event names that start with `incident:`: `prune()` skips their buckets, which are removed only when they expire.

```
SET fraud-detector:incident:not-found:10.0.0.99 1 PX 600000
```

A bucket belongs to a time window when it starts before the end of the window, so occurrences near the edges may be counted or left out within one bucket. A query reads one hash per bucket: with the defaults, a time window of 1 minute reads 60 hashes and a time window of 1 hour reads 3,600, all in one pipeline. Increase `bucketSize` for long time windows e.g. `10000` for windows of an hour. The adapter uses a single redis connection and does not support redis cluster.

## Standalone application

`DetectorStandaloneApplication` runs the fraud detector as a separate service next to a web server like nginx. Each `DetectSample` is the source of an event: the status codes of its errors (`when`), its `expected` number of occurrences, and the response of a blocked client (`status`, `message`, `retryAfter`). `toErrorObserverOptions()` and `toDetectorOptions()` convert a sample to the options of `errorObserver` and `detector`.

```javascript
const app = DetectorStandaloneApplication.newContainer(); // uses DetectSamples
app.listen(3000);
```

| Endpoint | Description |
|---|---|
| `/detect` | 204 No Content, or the status of a sample with `Retry-After` when the client is blocked |
| `/error/:status` | Records a forwarded error e.g. `/error/404` and responds with the same status, or with the status of a sample when the error opens an incident |

The client is the address that the web server sets in `X-Forwarded-For`. The header is trusted only from loopback and private addresses. Forward errors from nginx:

```nginx
location / {
    proxy_pass http://backend;
    proxy_intercept_errors on;
    # "=" sends the response of the fraud detector e.g. 429 instead of the original error
    error_page 400 = /__error/400;
    error_page 401 = /__error/401;
    error_page 403 = /__error/403;
    error_page 404 = /__error/404;
}
location ~ ^/__error/(\d+)$ {
    internal;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass http://127.0.0.1:3000/error/$1;
}
```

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
