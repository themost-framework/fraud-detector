import ms from 'ms';

/**
 * A duration as a number of seconds e.g. 600, or as a string with a unit of the `ms` package e.g. "10m", "1h", "90s"
 */
export declare type Duration = number | string;

/**
 * Returns the number of seconds of a duration
 * @param value A number of seconds e.g. 600, or a string with a unit e.g. "10m"
 * @param name The name of the option, used in error messages
 */
export function toSeconds(value: Duration, name: string): number {
    if (typeof value === 'number') {
        if (!(value > 0) || !isFinite(value)) {
            throw new Error(`The ${name} must be a positive number of seconds or a string with a unit e.g. "10m"`);
        }
        return value;
    }
    // a string without a unit means milliseconds for ms, while a number means seconds here: reject it as ambiguous
    if (typeof value === 'string' && /[a-z]\s*$/i.test(value)) {
        const milliseconds = ms(value as ms.StringValue);
        if (typeof milliseconds === 'number' && milliseconds > 0 && isFinite(milliseconds)) {
            return milliseconds / 1000;
        }
    }
    throw new Error(`The ${name} must be a positive number of seconds or a string with a unit e.g. "10m"`);
}
