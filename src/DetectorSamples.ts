import type { DetectEvent } from './FraudDetectorService';

/**
 * Sample events of a web server: errors of missing resources, forbidden requests and invalid requests.
 * `DetectorStandaloneApplication` uses them for events which are not configured.
 */
export const DetectSamples: Array<DetectEvent> = [
    {
        name: 'not_found',
        expected: 3,
        when: 404,
        status: 429,
        message: 'Too many requests to missing resources',
        ttl: '1m'
    },
    {
        name: 'forbidden',
        expected: 1,
        when: [401, 403],
        status: 429,
        message: 'Too many forbidden requests',
        ttl: '2m'
    },
    {
        name: 'bad_request',
        expected: 1,
        when: 400,
        status: 429,
        message: 'Too many invalid requests',
        ttl: '2m'
    }
];
