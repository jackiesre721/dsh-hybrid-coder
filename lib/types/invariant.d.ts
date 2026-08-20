/**
 * Package-owned relational checks for durable `hybrid/route` events: payload
 * shape, turn/step ownership, and legal transitions.
 *
 * @module @richie.liu/dsh-hybrid-coder/invariant
 */
import type { Context } from '@deepseek-ai/cordis';
/** Cordis companion plugin name. */
export declare const name = "hybrid-coder-invariant";
/** Invariant registry required by the companion. */
export declare const inject: string[];
/** Register the package invariant companion. */
export declare const apply: (ctx: Context) => Promise<() => void>;
//# sourceMappingURL=invariant.d.ts.map