import fs from 'fs';
import path from 'path';
import { parse } from '@babel/parser';

const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.covai', '.covai-system-test', 'test-results', 'playwright-report']);
const MAX_ROWS = 60;
const OPTION_KEYS = new Set(['type', 'required', 'default', 'enum', 'ref', 'unique', 'trim', 'lowercase', 'index', 'min', 'max', 'minlength', 'maxlength']);

const keyName = (node) => node?.name ?? node?.value;
const propertiesOf = (node) => (node?.type === 'ObjectExpression' ? node.properties.filter((item) => item.type === 'ObjectProperty') : []);
const propertyOf = (node, name) => propertiesOf(node).find((item) => keyName(item.key) === name)?.value;
const lastName = (node) => (node?.type === 'MemberExpression' ? keyName(node.property) : node?.type === 'CallExpression' ? lastName(node.callee) : node?.name ?? node?.value);

const typeName = (node) => {
    const name = String(lastName(node) || '');
    if (/^(?:Number|Decimal128|Int32|Double|BigInt)$/i.test(name)) return 'Number';
    if (/^Boolean$/i.test(name)) return 'Boolean';
    if (/^Date$/i.test(name)) return 'Date';
    if (/^ObjectId$/i.test(name)) return 'ObjectId';
    return 'String';
};

const enumOf = (node) => {
    const list = node?.type === 'ObjectExpression' ? propertyOf(node, 'values') : node;
    const values = list?.type === 'ArrayExpression' ? list.elements.map((item) => item?.value).filter((value) => value !== undefined && value !== null) : [];
    return values.length ? values : null;
};

const isRequired = (node) => Boolean(node) && (node.value === true || node.type === 'ArrayExpression' && node.elements[0]?.value === true);

const fieldOf = (node, schemas) => {
    if (node?.type === 'ArrayExpression') return { type: 'Array', enumValues: null, item: node.elements[0] ? fieldOf(node.elements[0], schemas) : null };
    if (node?.type === 'NewExpression' || node?.type === 'Identifier' && schemas.has(node.name)) {
        const nested = node.type === 'Identifier' ? schemas.get(node.name) : schemaOf(node.arguments[0], schemas);
        return { type: 'Object', enumValues: null, fields: nested?.fields || {} };
    }
    if (node?.type === 'ObjectExpression') {
        const declared = propertyOf(node, 'type');
        // `{ type: String }` declares one field; `{ street: String, city: String }` is a nested document.
        if (declared && !(declared.type === 'ObjectExpression' && propertyOf(declared, 'type') && propertiesOf(node).some((item) => !OPTION_KEYS.has(keyName(item.key))))) {
            return { ...fieldOf(declared, schemas), enumValues: enumOf(propertyOf(node, 'enum')) };
        }
        return { type: 'Object', enumValues: null, fields: schemaOf(node, schemas).fields };
    }
    return { type: typeName(node), enumValues: null };
};

const schemaOf = (node, schemas) => {
    const fields = {};
    const required = [];
    for (const property of propertiesOf(node)) {
        const name = keyName(property.key);
        fields[name] = fieldOf(property.value, schemas);
        if (isRequired(propertyOf(property.value, 'required'))) required.push(name);
    }
    return { fields, required };
};

const walk = (node, visit) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach((item) => walk(item, visit));
    if (typeof node.type !== 'string') return;
    visit(node);
    for (const [key, value] of Object.entries(node)) if (key !== 'loc' && value && typeof value === 'object') walk(value, visit);
};

/**
 * Reads the Mongoose models declared in one source file, nested documents included.
 *
 * @param {string} code
 * @returns {Record<string, {fields: object, required: string[]}>|null} null when the file cannot be parsed
 */
export const readMongooseModels = (code) => {
    let ast;
    try {
        ast = parse(code, { sourceType: 'unambiguous', errorRecovery: true, plugins: ['typescript', 'decorators-legacy'] });
    } catch {
        return null; // The caller falls back to its own reader for a file this parser rejects.
    }
    const schemas = new Map();
    const models = {};
    const isSchema = (node) => node?.type === 'NewExpression' && lastName(node.callee) === 'Schema';
    walk(ast.program, (node) => {
        if (node.type === 'VariableDeclarator' && isSchema(node.init)) schemas.set(node.id.name, schemaOf(node.init.arguments[0], schemas));
    });
    walk(ast.program, (node) => {
        if (node.type !== 'CallExpression' || lastName(node.callee) !== 'model') return;
        const [name, schema] = node.arguments;
        if (name?.type !== 'StringLiteral' || !schema) return;
        const found = isSchema(schema) ? schemaOf(schema.arguments[0], schemas) : schemas.get(schema.name);
        if (found) models[name.value] = found;
    });
    return models;
};

/** Arrays of records the project ships as JSON (catalogs, fixtures, seed files). */
export const collectProjectRecordSets = (rootDir) => {
    const sets = [];
    let visited = 0;
    const scan = (directory, depth) => {
        if (depth > 5) return;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (++visited > 3000 || sets.length >= 30) return;
            if (entry.isSymbolicLink() || IGNORED.has(entry.name) || entry.name.startsWith('.')) continue;
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) { scan(file, depth + 1); continue; }
            if (!/\.json$/i.test(entry.name) || /^(?:package|package-lock|tsconfig|jsconfig|manifest|vercel|components)\b|credential|secret|service[-_]account/i.test(entry.name)) continue;
            if (fs.statSync(file).size > 1_000_000) continue;
            let data;
            try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
                console.warn(`[mongooseSeedData] Skipped ${path.relative(rootDir, file)}: ${error.message}`);
                continue;
            }
            const base = path.basename(entry.name, '.json');
            const candidates = Array.isArray(data) ? [[base, data]] : Object.entries(data || {});
            for (const [name, rows] of candidates) {
                if (Array.isArray(rows) && rows.length && rows.every((row) => row && typeof row === 'object' && !Array.isArray(row))) sets.push({ name, rows });
            }
        }
    };
    if (rootDir && fs.existsSync(rootDir)) scan(rootDir, 0);
    return sets;
};

const singular = (value) => String(value).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/ies$/, 'y').replace(/s$/, '');

const withIds = (row, nextId) => {
    const out = Object.fromEntries(Object.entries(row).map(([key, value]) => [key,
        Array.isArray(value) ? value.map((item) => (item && typeof item === 'object' && !Array.isArray(item) ? withIds(item, nextId) : item)) : value]));
    const own = row._id && typeof row._id === 'object' ? row._id.$oid : row._id;
    return { ...out, _id: String(own || nextId()) };
};

/**
 * Picks the project's own records for a model: every required field has to be present. Real data renders
 * real pages, where invented rows leave lists empty or break the component that reads a nested field.
 */
export const matchProjectRecords = (modelName, model, sets, nextId) => {
    const own = Object.keys(model.fields || {}).filter((name) => !/^_?id$/.test(name));
    const required = (model.required || []).filter((name) => !/^_?id$/.test(name));
    let best = null;
    for (const { name, rows } of sets) {
        if (!required.every((field) => rows.every((row) => row[field] !== undefined))) continue;
        const shared = own.filter((field) => rows[0][field] !== undefined).length;
        const sameName = singular(name) === singular(modelName);
        if (!shared || !sameName && (shared < 2 || shared < own.length / 2)) continue;
        // A field the schema does not declare means the records describe something else.
        const foreign = Object.keys(rows[0]).filter((field) => !/^_?id$|^(?:created|updated)/i.test(field) && !own.includes(field)).length;
        const score = shared * 2 - foreign + (sameName ? 5 : 0);
        if (score > 0 && score > (best?.score ?? 0)) best = { score, rows };
    }
    return best ? best.rows.slice(0, MAX_ROWS).map((row) => withIds(row, nextId)) : null;
};
