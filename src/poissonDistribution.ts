import {add, exp, log, lgamma, MathType} from 'mathjs';
/**
 * Poisson Distribution
 *
 *       k     -λ
 *      λ  *  e
 * p = ----------
 *         k!
 *
 * where λ = expected, k = observed
 */

/**
 * Calculates the probability of a number of successes based on the expected value
 * @param {number} observed - The number of occurences
 * @param {number} expected - The expected value
 * @returns {*} The calculated probability
 */
function poissonProbabilityApproximation (observed: number, expected: number): any {
    if (observed < 0) {
        return 0;
    }
    if (expected === 0) {
        return observed === 0 ? 1 : 0;
    }
    // compute in log space: λ^k and k! both overflow to Infinity for k > 170
    // ln p = k * ln(λ) - λ - ln(k!)
    return exp(observed * log(expected) - expected - lgamma(observed + 1));
}


/**
 * Calculates the probability of occurrences greater than a number of occurrences  based on the expected value
 * @param {number} observed - The number of occurences
 * @param {number} expected - The expected value
 * @returns {*} The calculated probability
 */
function poissonProbabilityGreaterThan (observed: number, expected: number): any
{
    return 1 - poissonProbabilityLowerOrEqual(observed, expected);
}

/**
 * Calculates the probability of occurrences lower than a number of occurences based on the expected value
 * @param {number} observed - The number of occurences
 * @param {number} expected - The expected value
 * @returns {*} The calculated probability
 */
function poissonProbabilityLowerThan (observed: number, expected: number): any {
    let k = observed - 1
    let res: MathType = 0;
    while(k>=0) {
        res = add(res, poissonProbabilityApproximation(k, expected));
        k -= 1;
    }
    return res;
}

/**
 * Calculates the probability of occurrences greater or equal to a number of occurrences based on the expected value
 * @param {number} observed - The number of occurences
 * @param {number} expected - The expected value
 * @returns {*} The calculated probability
 */
function poissonProbabilityGreaterOrEqual (observed: number, expected: number): any
{
    return 1 - poissonProbabilityLowerThan(observed, expected);
}

/**
 * Calculates the probability of occurrences lower or equal to a number of occurrences  based on the expected value
 * @param {number} observed - The number of occurences
 * @param {number} expected - The expected value
 * @returns {*} The calculated probability
 */
function poissonProbabilityLowerOrEqual (observed: number, expected: number): any {
    let k = observed
    let res: MathType = 0;
    while(k>=0) {
        res = add(res, poissonProbabilityApproximation(k, expected));
        k -= 1;
    }
    return res;
}

export {
    poissonProbabilityApproximation,
    poissonProbabilityGreaterThan,
    poissonProbabilityGreaterOrEqual,
    poissonProbabilityLowerThan,
    poissonProbabilityLowerOrEqual
}