import Express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import request from 'superagent';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';
import { FraudDetectorService, MemoryObservationAdapter, ObservationStorage, RedisObservationAdapter } from '@themost/fraud-detector';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

function getServerAddress(server: Server) {
    const address = server.address();
    if (typeof address === 'string') {
        return address;
    } else if (address && typeof address === 'object') {
        return `http://127.0.0.1:${address.port}`;
    }
    throw new Error('Server is not listening');
}

const NOT_FOUND = 'not-found';

describe('Express Application', () => {

    let server: Server;
    let dataApp: ExpressDataApplication;
    let blocked: Set<string>;

    /**
     * Sends a request as a client with the given address
     */
    function get(path: string, client: string) {
        return request.get(`${getServerAddress(server)}${path}`)
            .set('X-Forwarded-For', client)
            // resolve for every status code, tests check the status
            .ok(() => true);
    }

    beforeAll(() => {
        // the application which holds fraud detector services
        dataApp = new ExpressDataApplication();
        // a client gets an average of 3 not found responses per minute
        dataApp.getConfiguration().setSourceAt('settings/fraudDetector/events', [
            { name: NOT_FOUND, expected: 3 }
        ]);
        dataApp.useStrategy(ObservationStorage, RedisObservationAdapter);
        dataApp.useService(FraudDetectorService);
        blocked = new Set<string>();
        // block the clients of not found spikes
        dataApp.getService(FraudDetectorService).detected.subscribe(({ event, spikes }) => {
            if (event === NOT_FOUND) {
                spikes.forEach((spike) => blocked.add(spike.key));
            }
        });

        const app = Express();
        // use X-Forwarded-For as client address e.g. behind a reverse proxy
        app.set('trust proxy', true);

        // reject requests of blocked clients
        app.use((req: Request, res: Response, next: NextFunction) => {
            if (req.ip && blocked.has(req.ip)) {
                return res.status(429).set('Retry-After', '60').send('Too Many Requests');
            }
            return next();
        });

        app.get('/', (req, res) => {
            res.send('A sample application which demonstrates the use of Express with FraudDetectorService');
        });

        // handle 404 errors: record each not found response and block clients with much more than expected
        app.use(async (req: Request, res: Response, next: NextFunction) => {
            try {
                const client = req.ip || 'unknown';
                const storage = dataApp.getService(ObservationStorage);
                await storage.add(NOT_FOUND, client);
                // check only the client of this request
                const observation = await storage.getObservation({
                    event: NOT_FOUND,
                    key: client,
                    since: new Date(Date.now() - 60000) // the last minute
                });
                // the subscriber of detected blocks the client
                dataApp.getService(FraudDetectorService).detect([observation], NOT_FOUND);
                if (blocked.has(client)) {
                    return res.status(429).set('Retry-After', '60').send('Too Many Requests');
                }
                return res.status(404).send('Not Found');
            } catch (err) {
                return next(err);
            }
        });

        server = app.listen();
    });

    afterEach(async () => {
        blocked.clear();
        // start each test with an empty storage
        await dataApp.getService(ObservationStorage).prune(new Date(Date.now() + 60000));
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        // close the connection to redis
        await (dataApp.getService(ObservationStorage) as RedisObservationAdapter).finalize();
        const cache = dataApp.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should get index page', () => {
        return request.get(getServerAddress(server))
            .then(res => {
                expect(res.text).toBe('A sample application which demonstrates the use of Express with FraudDetectorService');
            });
    });

    it('should get not found for expected 404 requests', async () => {
        for (let i = 0; i < 5; i++) {
            const res = await get(`/missing-page-${i}`, '10.0.1.1');
            expect(res.status).toBe(404);
        }
        const res = await get('/', '10.0.1.1');
        expect(res.status).toBe(200);
    });

    it('should block client with too many 404 requests', async () => {
        const statuses: number[] = [];
        // a client scans for hidden urls
        for (let i = 0; i < 15; i++) {
            const res = await get(`/hidden-${i}`, '10.0.0.99');
            statuses.push(res.status);
        }
        // P(X >= 12 | X > 0) for λ = 3 is about 7.7e-5, the first count below the default threshold 1e-4
        expect(statuses.slice(0, 11)).toEqual(new Array(11).fill(404));
        expect(statuses.slice(11)).toEqual(new Array(4).fill(429));
        // the client is blocked for all urls
        const res = await get('/', '10.0.0.99');
        expect(res.status).toBe(429);
        expect(res.headers['retry-after']).toBe('60');
    });

    it('should not block other clients', async () => {
        for (let i = 0; i < 15; i++) {
            await get(`/hidden-${i}`, '10.0.0.99');
        }
        await get('/missing-page', '10.0.1.1');
        const notFound = await get('/missing-page', '10.0.1.2');
        expect(notFound.status).toBe(404);
        const index = await get('/', '10.0.1.1');
        expect(index.status).toBe(200);
        // the scanner is still blocked
        const blockedClient = await get('/', '10.0.0.99');
        expect(blockedClient.status).toBe(429);
    });
});
