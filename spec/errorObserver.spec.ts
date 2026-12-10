import Express, { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import request from 'superagent';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';
import { HttpError } from '@themost/common';
import { FraudDetectorService, errorObserver, errorObservers, MemoryObservationAdapter, ObservationStorage } from '@themost/fraud-detector';
import { useNoopDataAdapter } from './NoopDataAdapter';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('errorObserver', () => {

    let dataApp: ExpressDataApplication;
    let observationStore: ObservationStorage;
    let server: Server | undefined;
    const subjects = ['10.0.0.99', '10.0.1.1', 'alice'];

    /**
     * Starts an express application which throws the error of the status code in the path e.g. /error/404
     */
    function serve(useContext: boolean, ...handlers: ErrorRequestHandler[]): Server {
        const app = Express();
        app.set('trust proxy', true);
        if (useContext) {
            app.use(dataApp.middleware());
        }
        app.get('/error/:status', (req, res, next) => {
            next(new HttpError(parseInt(req.params.status as string, 10)));
        });
        handlers.forEach((handler) => app.use(handler));
        app.use((err: any, req: Request, res: Response, next: NextFunction) => {
            res.status(err.statusCode || 500).send(err.message);
        });
        server = app.listen();
        return server;
    }

    function get(target: Server, path: string, client: string, user?: string) {
        const address = target.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        const req = request.get(`http://127.0.0.1:${port}${path}`)
            .set('X-Forwarded-For', client)
            .ok(() => true);
        return user ? req.set('X-User', user) : req;
    }

    async function getMany(target: Server, path: string, client: string, count: number, user?: string) {
        const statuses: number[] = [];
        for (let i = 0; i < count; i++) {
            statuses.push((await get(target, path, client, user)).status);
        }
        return statuses;
    }

    beforeAll(() => {
        dataApp = new ExpressDataApplication();
        // a client gets an average of 3 not found errors and 1 forbidden error per minute
        dataApp.getConfiguration().setSourceAt('settings/fraudDetector/events', [
            { name: 'not-found', expected: 3 },
            { name: 'forbidden', expected: 1 }
        ]);
        useNoopDataAdapter(dataApp);
        dataApp.useStrategy(ObservationStorage, MemoryObservationAdapter);
        dataApp.useService(FraudDetectorService);
        observationStore = dataApp.getService(ObservationStorage);
    });

    afterEach(async () => {
        if (server) {
            const closing = server;
            server = undefined;
            await new Promise<void>((resolve) => closing.close(() => resolve()));
        }
        await observationStore.prune(new Date(Date.now() + 60000));
        for (const event of ['not-found', 'forbidden']) {
            for (const subject of subjects) {
                await observationStore.incidents.close(event, subject);
            }
        }
    });

    afterAll(async () => {
        const cache = dataApp.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should pass expected errors', async () => {
        const target = serve(true, errorObserver({ event: 'not-found', when: 404, ttl: 60 }));
        const res = await get(target, '/error/404', '10.0.1.1');
        expect(res.status).toBe(404);
        const observation = await observationStore.getObservation({ event: 'not-found', subject: '10.0.1.1', since: new Date(Date.now() - 60000) });
        expect(observation.count).toBe(1);
        expect(await observationStore.incidents.exists('not-found', '10.0.1.1')).toBe(false);
    });

    it('should open an incident on spike', async () => {
        const target = serve(true, errorObserver({ event: 'not-found', when: 404, ttl: 60 }));
        const statuses = await getMany(target, '/error/404', '10.0.0.99', 12);
        // P(X >= 12 | X > 0) for λ = 3 is about 7.7e-5, the first count below the default threshold 1e-4
        expect(statuses.slice(0, 11)).toEqual(new Array(11).fill(404));
        expect(statuses[11]).toBe(429);
        const res = await get(target, '/error/404', '10.0.0.99');
        expect(res.text).toBe('Too Many Requests');
        expect(res.headers['retry-after']).toBe('60');
        expect(await observationStore.incidents.exists('not-found', '10.0.0.99')).toBe(true);
        // other clients are not affected
        expect((await get(target, '/error/404', '10.0.1.1')).status).toBe(404);
    });

    it('should not observe other errors', async () => {
        const target = serve(true, errorObserver({ event: 'not-found', when: 404, ttl: 60 }));
        const statuses = await getMany(target, '/error/403', '10.0.0.99', 15);
        expect(statuses).toEqual(new Array(15).fill(403));
        const observation = await observationStore.getObservation({ event: 'not-found', subject: '10.0.0.99', since: new Date(Date.now() - 60000) });
        expect(observation.count).toBe(0);
    });

    it('should observe a list of status codes', async () => {
        const target = serve(true, errorObserver({ event: 'forbidden', when: [401, 403], ttl: 60 }));
        await get(target, '/error/401', '10.0.0.99');
        await get(target, '/error/403', '10.0.0.99');
        await get(target, '/error/404', '10.0.0.99');
        const observation = await observationStore.getObservation({ event: 'forbidden', subject: '10.0.0.99', since: new Date(Date.now() - 60000) });
        expect(observation.count).toBe(2);
    });

    it('should use one observer per event', async () => {
        const target = serve(true,
            errorObserver({ event: 'not-found', when: 404, ttl: 60 }),
            errorObserver({ event: 'forbidden', when: (err) => err.statusCode === 403, ttl: 30, status: 403, message: 'Forbidden' })
        );
        // P(X >= 7 | X > 0) for λ = 1 is about 1.3e-4 and P(X >= 8 | X > 0) about 1.6e-5
        const statuses = await getMany(target, '/error/403', '10.0.0.99', 8);
        expect(statuses).toEqual(new Array(8).fill(403));
        expect(await observationStore.incidents.exists('forbidden', '10.0.0.99')).toBe(true);
        expect(await observationStore.incidents.exists('not-found', '10.0.0.99')).toBe(false);
        const notFound = await observationStore.getObservation({ event: 'not-found', subject: '10.0.0.99', since: new Date(Date.now() - 60000) });
        expect(notFound.count).toBe(0);
    });

    it('should use subject of request', async () => {
        const target = serve(true, errorObserver({
            event: 'forbidden',
            when: 403,
            ttl: 60,
            subject: (req) => req.get('X-User')
        }));
        // the same user from different addresses
        for (let i = 0; i < 8; i++) {
            await get(target, '/error/403', `10.0.2.${i}`, 'alice');
        }
        expect(await observationStore.incidents.exists('forbidden', 'alice')).toBe(true);
        // errors of requests without a subject are not observed
        expect((await getMany(target, '/error/403', '10.0.1.1', 8))).toEqual(new Array(8).fill(403));
    });

    it('should throw error without request context', async () => {
        const target = serve(false, errorObserver({ event: 'not-found', when: 404, ttl: 60 }));
        const res = await get(target, '/error/404', '10.0.1.1');
        expect(res.status).toBe(500);
        expect(res.text).toMatch(/request context is not available/);
        // other errors are passed as they are
        expect((await get(target, '/error/403', '10.0.1.1')).status).toBe(403);
    });

    it('should validate options', () => {
        expect(() => errorObserver(undefined as any)).toThrow();
        expect(() => errorObserver({ event: '', when: 404, ttl: 60 })).toThrow();
        expect(() => errorObserver({ event: 'not-found', when: 404, ttl: 0 })).toThrow();
        expect(() => errorObserver({ event: 'not-found', when: 'not-found' as any, ttl: 60 })).toThrow();
        expect(() => errorObserver({ event: 'not-found', when: 404, ttl: 'later' })).toThrow();
        expect(() => errorObserver({ event: 'not-found', when: 404, ttl: '600' })).toThrow();
        expect(() => errorObserver({ event: 'not-found', when: 404, ttl: '10m', window: -1 })).toThrow();
    });

    it('should use ttl and window with a unit', async () => {
        const target = serve(true, errorObserver({ event: 'not-found', when: 404, ttl: '2h', window: '1m' }));
        const statuses = await getMany(target, '/error/404', '10.0.0.99', 12);
        expect(statuses[11]).toBe(429);
        const res = await get(target, '/error/404', '10.0.0.99');
        expect(res.headers['retry-after']).toBe('7200');
        expect(await observationStore.incidents.exists('not-found', '10.0.0.99')).toBe(true);
    });

    describe('errorObservers', () => {

        it('should observe many events with one handler', async () => {
            const target = serve(true, errorObservers([
                { event: 'not-found', when: 404, ttl: 60 },
                { event: 'forbidden', when: [401, 403], ttl: 30, status: 403, message: 'Forbidden' }
            ]));
            expect((await get(target, '/error/404', '10.0.0.99')).status).toBe(404);
            // P(X >= 8 | X > 0) for λ = 1 is about 1.6e-5, the first count below the default threshold 1e-4
            const statuses = await getMany(target, '/error/403', '10.0.0.99', 8);
            expect(statuses).toEqual(new Array(8).fill(403));
            const res = await get(target, '/error/401', '10.0.0.99');
            expect(res.text).toBe('Forbidden');
            expect(res.headers['retry-after']).toBe('30');
            const since = new Date(Date.now() - 60000);
            expect((await observationStore.getObservation({ event: 'not-found', subject: '10.0.0.99', since })).count).toBe(1);
            expect((await observationStore.getObservation({ event: 'forbidden', subject: '10.0.0.99', since })).count).toBe(9);
            expect(await observationStore.incidents.exists('forbidden', '10.0.0.99')).toBe(true);
            expect(await observationStore.incidents.exists('not-found', '10.0.0.99')).toBe(false);
        });

        it('should pass other errors', async () => {
            const target = serve(true, errorObservers([
                { event: 'not-found', when: 404, ttl: 60 },
                { event: 'forbidden', when: 403, ttl: 60 }
            ]));
            const res = await get(target, '/error/400', '10.0.1.1');
            expect(res.status).toBe(400);
            expect(res.headers['retry-after']).toBeUndefined();
        });

        it('should use the first observer which opens an incident', async () => {
            // both observers record 404 errors
            const target = serve(true, errorObservers([
                { event: 'not-found', when: 404, ttl: 60 },
                { event: 'forbidden', when: () => true, ttl: 30, status: 403, message: 'Forbidden' }
            ]));
            // the forbidden observer (λ = 1) opens an incident at the 8th error
            const statuses = await getMany(target, '/error/404', '10.0.0.99', 8);
            expect(statuses).toEqual([...new Array(7).fill(404), 403]);
            let res = await get(target, '/error/404', '10.0.0.99');
            expect(res.status).toBe(403);
            expect(res.headers['retry-after']).toBe('30');
            // the not found observer (λ = 3) opens an incident at the 12th error, and it comes first
            await getMany(target, '/error/404', '10.0.0.99', 2);
            res = await get(target, '/error/404', '10.0.0.99');
            expect(res.status).toBe(429);
            expect(res.text).toBe('Too Many Requests');
            expect(res.headers['retry-after']).toBe('60');
        });

        it('should validate options', () => {
            expect(() => errorObservers(undefined as any)).toThrow();
            expect(() => errorObservers([])).toThrow();
            expect(() => errorObservers([
                { event: 'not-found', when: 404, ttl: 60 },
                { event: 'forbidden', when: 403, ttl: 0 }
            ])).toThrow();
        });
    });
});
