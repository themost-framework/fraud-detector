import { Server } from 'http';
import request from 'superagent';
import { DataCacheStrategy } from '@themost/data';
import {
    DetectorStandaloneApplication,
    DetectSamples,
    FraudDetectorService,
    MemoryObservationAdapter,
    ObservationStorage,
    RedisObservationAdapter,
    toDetectorOptions,
    toErrorObserverOptions
} from '@themost/fraud-detector';
import { useNoopDataAdapter } from './NoopDataAdapter';

declare interface DataCacheStrategyWithFinalize {
    finalize?: () => Promise<void>;
}

describe('DetectorStandaloneApplication', () => {

    let application: DetectorStandaloneApplication;
    let observationStore: ObservationStorage;
    let server: Server;
    const subjects = ['10.0.1.1', '10.0.0.66'];

    function send(path: string, client: string) {
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        return request.get(`http://127.0.0.1:${port}${path}`)
            .set('X-Forwarded-For', client)
            .ok(() => true);
    }

    beforeAll(async () => {
        application = new DetectorStandaloneApplication();
        // the default storage is redis: close its connection and use memory storage
        await (application.getService(ObservationStorage) as RedisObservationAdapter).finalize();
        useNoopDataAdapter(application);
        application.useStrategy(ObservationStorage, MemoryObservationAdapter);
        observationStore = application.getService(ObservationStorage);
        server = DetectorStandaloneApplication.newContainer(application).listen();
    });

    afterEach(async () => {
        await observationStore.prune(new Date(Date.now() + 60000));
        for (const sample of DetectSamples) {
            for (const subject of subjects) {
                await observationStore.incidents.close(sample.event, subject);
            }
        }
    });

    afterAll(async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const cache = application.getConfiguration().getStrategy(DataCacheStrategy as any);
        if (cache) {
            await (cache as DataCacheStrategyWithFinalize).finalize?.();
        }
    });

    it('should convert a sample to error observer and detector options', () => {
        const sample = { event: 'forbidden', when: [401, 403], status: 429, message: 'Too many forbidden requests', retryAfter: '2m' };
        expect(toErrorObserverOptions(sample)).toEqual({
            event: 'forbidden', when: [401, 403], ttl: '2m', window: undefined, status: 429, message: 'Too many forbidden requests'
        });
        expect(toDetectorOptions(sample)).toEqual({
            event: 'forbidden', retryAfter: '2m', status: 429, message: 'Too many forbidden requests'
        });
        expect(toErrorObserverOptions({ event: 'not_found', when: 404 }).ttl).toBe(60);
    });

    it('should configure the events of the samples', () => {
        const service = application.getService(FraudDetectorService);
        for (const sample of DetectSamples) {
            expect(service.events.get(sample.event)).toEqual({ name: sample.event, expected: sample.expected });
        }
    });

    it('should pass clients which are not blocked', async () => {
        const res = await send('/detect', '10.0.1.1');
        expect(res.status).toBe(204);
    });

    it('should send back forwarded errors', async () => {
        expect((await send('/error/404', '10.0.1.1')).status).toBe(404);
        expect((await send('/error/500', '10.0.1.1')).status).toBe(500);
        expect((await send('/error/not-a-status', '10.0.1.1')).status).toBe(400);
        expect((await send('/error/200', '10.0.1.1')).status).toBe(400);
    });

    it('should block a client after a spike of forwarded errors', async () => {
        const statuses: number[] = [];
        for (let i = 0; i < 12; i++) {
            statuses.push((await send('/error/404', '10.0.0.66')).status);
        }
        // λ=3: the 12th not found error is a spike
        expect(statuses.slice(0, 11).every((status) => status === 404)).toBe(true);
        expect(statuses[11]).toBe(429);
        const blocked = await send('/detect', '10.0.0.66');
        expect(blocked.status).toBe(429);
        expect(blocked.headers['retry-after']).toBe('60');
        expect(blocked.text).toBe('Too many requests to missing resources');
        // other clients are not blocked
        expect((await send('/detect', '10.0.1.1')).status).toBe(204);
    });
});
