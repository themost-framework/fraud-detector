import { DataConfigurationStrategy } from '@themost/data';

/**
 * A data adapter which does nothing: express data contexts require a default data adapter,
 * which is closed when a request ends, even when an application does not use a database.
 */
export class NoopDataAdapter {
    constructor(public options?: any) {
    }
    open(callback: (err?: Error) => void) {
        return callback();
    }
    close(callback: (err?: Error) => void) {
        return callback();
    }
    execute(query: any, values: any, callback: (err?: Error) => void) {
        return callback(new Error('A database is not available'));
    }
}

/**
 * Configures a default data adapter which does nothing, unless a default data adapter is configured
 */
export function useNoopDataAdapter(app: { getConfiguration(): any }) {
    const configuration = app.getConfiguration();
    const adapters: any[] = configuration.getSourceAt('adapters') || [];
    if (adapters.some((adapter) => adapter && adapter.default)) {
        return;
    }
    (configuration.getStrategy(DataConfigurationStrategy as any) as DataConfigurationStrategy).adapterTypes.set('noop', {
        invariantName: 'noop',
        name: 'Noop Data Adapter',
        type: NoopDataAdapter
    });
    configuration.setSourceAt('adapters', [
        ...adapters,
        { name: 'noop', invariantName: 'noop', default: true, options: {} }
    ]);
}
