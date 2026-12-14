/**
 * PostgreSQL text and jsonb cannot store U+0000. Program output and fuzzed request bodies can contain it,
 * and a single such character made the whole save (and the job behind it) fail.
 * Returns the same reference when there is nothing to remove.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export const stripNullBytes = (value) => {
    if (typeof value === "string") {
        return value.includes("\u0000") ? value.replaceAll("\u0000", "") : value;
    }
    if (Array.isArray(value)) {
        let copy = null;
        value.forEach((item, index) => {
            const clean = stripNullBytes(item);
            if (clean !== item) (copy ||= [...value])[index] = clean;
        });
        return copy || value;
    }
    if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        let copy = null;
        for (const [key, item] of Object.entries(value)) {
            const cleanKey = stripNullBytes(key);
            const clean = stripNullBytes(item);
            if (clean === item && cleanKey === key) continue;
            copy ||= { ...value };
            if (cleanKey !== key) delete copy[key];
            copy[cleanKey] = clean;
        }
        return copy || value;
    }
    return value;
};
