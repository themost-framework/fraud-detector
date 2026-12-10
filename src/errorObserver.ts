import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
// declares req.context
import type {} from '@themost/express';
import { HttpError } from '@themost/common';
import { ObservationStorage } from './ObservationStorage';
import { FraudDetectorService } from './FraudDetectorService';
import { Duration, toSeconds } from './duration';

export declare interface ErrorObserverOptions {
    /** The name of the event to observe e.g. "not-found". The event must be configured in FraudDetectorService. */
    event: string;
    /**
     * The errors to observe: a status code e.g. 404, a list of status codes or a function which tests an error.
     * The status code of an error is `err.statusCode` or `err.status`.
     */
    when: number | number[] | ((err: any, req: Request) => boolean);
    /**
     * The time to live of an open incident: a number of seconds e.g. 600, or a string with a unit e.g. "10m".
     * Requests of its subject are rejected for this time.
     */
    ttl: Duration;
    /**
     * Returns the subject of a request e.g. a user name. Errors of requests without a subject are not observed.
     * Default: the remote address of the request (`req.ip`)
     */
    subject?: (req: Request) => string | undefined;
    /**
     * The time window of observations which are checked for spikes: a number of seconds e.g. 60,
     * or a string with a unit e.g. "1m". Default: 60 (the last minute)
     */
    window?: Duration;
    /** The status code of the request which opens an incident. Default: 429 (Too Many Requests) */
    status?: number;
    /** The message of the request which opens an incident. Default: "Too Many Requests" */
    message?: string;
}

function getStatusCode(err: any): number | undefined {
    if (err == null) {
        return;
    }
    return err.statusCode || err.status;
}

declare interface ObserveResult {
    /** The error to pass to the next error handler: the same error, or an `HttpError` when the request opens an incident */
    error: any;
    /** The number of seconds of the `Retry-After` header, when the request opens an incident */
    retryAfter?: number;
}

/**
 * Observes an error of a request
 */
declare type ObserveFunction = (err: any, req: Request) => Promise<ObserveResult>;

function createObserve(options: ErrorObserverOptions): ObserveFunction {
    if (options == null || typeof options.event !== 'string' || options.event.length === 0) {
        throw new Error('The event of an error observer must be a non-empty string');
    }
    const ttl = toSeconds(options.ttl, 'ttl of an error observer');
    const window = toSeconds(options.window == null ? 60 : options.window, 'window of an error observer');
    const { when } = options;
    let matches: (err: any, req: Request) => boolean;
    if (typeof when === 'number') {
        matches = (err) => getStatusCode(err) === when;
    } else if (Array.isArray(when)) {
        matches = (err) => when.indexOf(getStatusCode(err) as number) >= 0;
    } else if (typeof when === 'function') {
        matches = when;
    } else {
        throw new Error('The errors of an error observer must be a status code, a list of status codes or a function');
    }
    const {
        event,
        subject = (req: Request) => req.ip,
        status = 429,
        message = 'Too Many Requests'
    } = options;
    return async (err: any, req: Request) => {
        if (!matches(err, req)) {
            return { error: err };
        }
        const application = req.context && req.context.application;
        if (application == null) {
            return { error: new Error('The request context is not available. Use the middleware of the data application before error observers.') };
        }
        const value = subject(req);
        if (value == null || value.length === 0) {
            return { error: err };
        }
        const observationStore = application.getService(ObservationStorage);
        if (observationStore == null) {
            return { error: new Error('The observation storage is not available. Register a strategy for ObservationStorage.') };
        }
        const service = application.getService(FraudDetectorService);
        if (service == null) {
            return { error: new Error('The fraud detector service is not available. Register FraudDetectorService.') };
        }
        await observationStore.add(event, value);
        // check only the subject of this request
        const observation = await observationStore.getObservation({
            event,
            subject: value,
            since: new Date(Date.now() - window * 1000)
        });
        const spikes = service.detect([observation], event);
        if (spikes.length > 0) {
            // open an incident, which is shared by every application of the same storage
            await observationStore.incidents.put(event, value, ttl * 1000);
            return { error: new HttpError(status, message), retryAfter: Math.ceil(ttl) };
        }
        return { error: err };
    };
}

/**
 * Returns an error handler which observes errors of an event e.g. 404 errors, detects spikes of the subject of the request
 * and opens an incident for the subject when there is a spike.
 *
 * The handler gets `ObservationStorage` and `FraudDetectorService` from the application of the request context
 * (`req.context.application`), so it must be used after the middleware of the data application e.g.
 * ```javascript
 * app.use(dataApp.middleware(app));
 * app.use(detector({ event: 'not-found', retryAfter: 600 }));
 * // ... routes ...
 * app.use((req, res, next) => next(new HttpError(404)));
 * app.use(errorObserver({ event: 'not-found', when: 404, ttl: '10m' }));
 * ```
 * The error of the request which opens an incident is replaced by an `HttpError` (429 by default) with a `Retry-After` header.
 * Other errors are passed to the next error handler as they are.
 */
export function errorObserver(options: ErrorObserverOptions): ErrorRequestHandler {
    const observe = createObserve(options);
    return async (err: any, req: Request, res: Response, next: NextFunction) => {
        try {
            const result = await observe(err, req);
            if (result.retryAfter != null) {
                res.set('Retry-After', String(result.retryAfter));
            }
            return next(result.error);
        } catch (error) {
            return next(error);
        }
    };
}

/**
 * Returns an error handler which observes errors of many events with one handler e.g.
 * ```javascript
 * app.use(errorObservers([
 *     { event: 'not-found', when: 404, ttl: '10m' },
 *     { event: 'forbidden', when: [401, 403], ttl: '10m' }
 * ]));
 * ```
 * Every observer, in the given order, checks the original error of the request, so an error may be recorded for more than one event.
 * The error of the first observer which opens an incident is passed to the next error handler.
 * Other errors are passed to the next error handler as they are.
 */
export function errorObservers(options: ErrorObserverOptions[]): ErrorRequestHandler {
    if (!Array.isArray(options) || options.length === 0) {
        throw new Error('The options of error observers must be a non-empty array');
    }
    const observers = options.map((item) => createObserve(item));
    return async (err: any, req: Request, res: Response, next: NextFunction) => {
        try {
            let result: ObserveResult = { error: err };
            for (const observe of observers) {
                const value = await observe(err, req);
                // keep the result of the first observer which replaces the original error
                if (result.error === err) {
                    result = value;
                }
            }
            if (result.retryAfter != null) {
                res.set('Retry-After', String(result.retryAfter));
            }
            return next(result.error);
        } catch (error) {
            return next(error);
        }
    };
}
