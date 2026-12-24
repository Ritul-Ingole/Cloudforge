import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

/**
 * Adds `.openapi()` to Zod types. It must run before any contract schema is created (Zod 4 builds each schema with its
 * methods when it is made), so `components.ts` imports this file first. Parsing is not changed. Only the OpenAPI
 * subpath loads this file.
 */
extendZodWithOpenApi(z);
