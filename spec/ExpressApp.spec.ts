import Express, { NextFunction, Request, Response } from 'express';
import { Server } from 'http';
import request from 'superagent';
import { ExpressDataApplication } from '@themost/express';
import { DataCacheStrategy } from '@themost/data';
import { FraudDetectorService, ObservationStorage, RedisObservationAdapter } from '@themost/fraud-detector';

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
// a blocked client remains blocked for 60 seconds
const BLOCK_TTL = 60000;

declare interface Worker {
    dataApp: ExpressDataApplication;
    server: Server;
}

/**
 * Creates a worker e.g. a process of a cluster, with its own application and its own connection to redis
 */
function createWorker(): Worker {
    // the application which holds fraud detector services
    const dataApp = new ExpressDataApplication();
    // a client gets an average of 3 not found responses per minute
    dataApp.getConfiguration().setSourceAt('settings/fraudDetector/events', [
        { name: NOT_FOUND, expected: 3 }
    ]);
    dataApp.useStrategy(ObservationStorage, RedisObservationAdapter);
    dataApp.useService(FraudDetectorService);

    const app = Express();
    // use X-Forwarded-For as client address e.g. behind a reverse proxy
    app.set('trust proxy', true);

    // reject requests of blocked clients: the storage shares them between workers
    app.use(async (req: Request, res: Response, next: NextFunction) => {
        try {
            if (req.ip && await dataApp.getService(ObservationStorage).incidents.exists(NOT_FOUND, req.ip)) {
                return res.status(429).set('Retry-After', String(BLOCK_TTL / 1000)).send('Too Many Requests');
            }
            return next();
        } catch (err) {
            return next(err);
        }
    });

    app.get('/', (req, res) => {
        res.send('A sample application which demonstrates the use of Express with FraudDetectorService');
    });

    // handle 404 errors: record each not found response and block clients with much more than expected
    app.use(async (req: Request, res: Response, next: NextFunction) => {
        try {
            const subject = req.ip || 'unknown';
            const storage = dataApp.getService(ObservationStorage);
            await storage.add(NOT_FOUND, subject);
            // check only the client of this request
            const observation = await storage.getObservation({
                event: NOT_FOUND,
                subject: subject,
                since: new Date(Date.now() - 60000) // the last minute
            });
            const spikes = dataApp.getService(FraudDetectorService).detect([observation], NOT_FOUND);
            if (spikes.length) {
                // block the client in all workers
                await storage.incidents.put(NOT_FOUND, subject, BLOCK_TTL);
                return res.status(429).set('Retry-After', String(BLOCK_TTL / 1000)).send('Too Many Requests');
            }
            return res.status(404).send('Not Found');
        } catch (err) {
            return next(err);
        }
    });

    return { dataApp, server: app.listen() };
}

async function closeWorker(worker: Worker) {
    await new Promise<void>((resolve) => worker.server.close(() => resolve()));
    // close the connection to redis
    await (worker.dataApp.getService(ObservationStorage) as RedisObservationAdapter).finalize();
    const cache = worker.dataApp.getConfiguration().getStrategy(DataCacheStrategy as any);
    if (cache) {
        await (cache as DataCacheStrategyWithFinalize).finalize?.();
    }
}

describe('Express Application', () => {

    let worker: Worker;
    let otherWorker: Worker;
    const clients = ['10.0.0.99', '10.0.1.1', '10.0.1.2'];

    /**
     * Sends a request to a worker as a client with the given address
     */
    function get(path: string, client: string, target?: Worker) {
        return request.get(`${getServerAddress((target || worker).server)}${path}`)
            .set('X-Forwarded-For', client)
            // resolve for every status code, tests check the status
            .ok(() => true);
    }

    beforeAll(() => {
        worker = createWorker();
        otherWorker = createWorker();
    });

    afterEach(async () => {
        // start each test with an empty storage and without blocked clients
        const storage = worker.dataApp.getService(ObservationStorage);
        await storage.prune(new Date(Date.now() + 60000));
        await Promise.all(clients.map((client) => storage.incidents.close(NOT_FOUND, client)));
    });

    afterAll(async () => {
        await closeWorker(worker);
        await closeWorker(otherWorker);
    });

    it('should get index page', () => {
        return request.get(getServerAddress(worker.server))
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

    it('should block client in all workers', async () => {
        // the client spreads its requests between workers e.g. behind a load balancer
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++) {
            const res = await get(`/hidden-${i}`, '10.0.0.99', i % 2 ? otherWorker : worker);
            statuses.push(res.status);
        }
        // the workers count the not found responses of the client together
        expect(statuses.slice(0, 11)).toEqual(new Array(11).fill(404));
        // the 12th request goes to the other worker, which blocks the client
        expect(statuses[11]).toBe(429);
        // both workers reject the client
        expect((await get('/', '10.0.0.99', worker)).status).toBe(429);
        expect((await get('/', '10.0.0.99', otherWorker)).status).toBe(429);
    });

    it('should unblock client', async () => {
        for (let i = 0; i < 12; i++) {
            await get(`/hidden-${i}`, '10.0.0.99');
        }
        expect((await get('/', '10.0.0.99', otherWorker)).status).toBe(429);
        await worker.dataApp.getService(ObservationStorage).incidents.close(NOT_FOUND, '10.0.0.99');
        expect((await get('/', '10.0.0.99', otherWorker)).status).toBe(200);
    });
});
