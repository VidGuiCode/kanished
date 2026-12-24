// Types for test-only Vite features used in src tests (import.meta.glob in vectors.test.ts).
// esbuild bundles only src/main.ts, so this never ships.
/// <reference types="vite/client" />

// The three Node calls theme.test.ts needs to read the stylesheets from disk. They are declared by
// hand because the web app has no @types/node (a dependency the app rules out), and tsc checks only
// src/ — e2e/ imports node:fs freely but sits outside its include.
declare module "node:fs" {
  export function readFileSync(path: URL, encoding: "utf8"): string;
  export function readdirSync(path: URL): string[];
  export function statSync(path: URL): { isDirectory(): boolean };
}

declare module "node:worker_threads" {
  export class Worker {
    constructor(file: URL, options: { workerData: unknown });
    once<T>(event: "message", listener: (value: T) => void): this;
    once(event: "error", listener: (err: Error) => void): this;
  }
}
