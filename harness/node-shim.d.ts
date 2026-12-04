// Minimal ambient declarations so `tsc --noEmit` can check the Node-side harness, tests and
// scripts without @types/node (typescript is the only devDependency).
//
// Every `node:*` import is typed `any`. Deliberately NO Node globals (process, Buffer, URL,
// setTimeout, console, ...) are declared here: the same program type-checks the connector
// bundle, which runs in JavaScriptCore, and a Node global declared here would let bundle code
// that uses it type-check. Harness code imports what it needs from `node:*` modules instead.
declare module "node:*";

// Typed just enough that test callbacks get a (loosely typed) context parameter.
declare module "node:test" {
	type Fn = (t: any) => unknown;
	export function test(name: string, fn?: Fn): Promise<void>;
	export function test(name: string, options: object, fn?: Fn): Promise<void>;
	export function describe(name: string, fn?: Fn): Promise<void>;
	export function describe(name: string, options: object, fn?: Fn): Promise<void>;
	export const it: typeof test;
	export function before(fn: Fn): void;
	export function after(fn: Fn): void;
	export function beforeEach(fn: Fn): void;
	export function afterEach(fn: Fn): void;
}

// ESM `import.meta.url` (harness/scripts only; bundle files are scripts and can't use import.meta).
interface ImportMeta {
	url: string;
}
