import typescript from '@rollup/plugin-typescript';
import * as pkg from './package.json';
export default [
    {
        input: 'src/index.ts',
        output: {
            dir: 'dist',
            format: 'cjs',
            sourcemap: true
        },
        external: [...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies), /^@themost\//, /^node:/],
        plugins: [typescript()]
    },
    {
        input: 'src/index.ts',
        output: {
            file: 'dist/index.esm.js',
            format: 'esm',
            sourcemap: true
        },
        external: [...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies), /^@themost\//, /^node:/],
        plugins: [typescript()]
    },
    {
        input: 'src/standalone.ts',
        output: {
            dir: 'dist',
            format: 'cjs',
            sourcemap: true,
            banner: '#!/usr/bin/env node'
        },
        external: [...Object.keys(pkg.dependencies), ...Object.keys(pkg.peerDependencies), /^@themost\//, /^node:/],
        plugins: [typescript()]
    }
];
