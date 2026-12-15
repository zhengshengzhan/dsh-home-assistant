import { pathToFileURL } from 'node:url';
import { createDshRequire, resolveDshAnchor } from './runtime-anchor.js';

const anchor = resolveDshAnchor();
const requireHost = createDshRequire(anchor);
export const z = (await import(pathToFileURL(requireHost.resolve('@deepseek-ai/schemastery')).href)).default;
export const { defineTool } = await import(pathToFileURL(requireHost.resolve('@deepseek-ai/dsh-tools')).href);
