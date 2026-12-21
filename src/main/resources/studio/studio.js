// Gateway Studio: edits gw_flow, gw_flow_step, gw_mapping_rule, gw_target_system(_header) and gw_lookup_entry
// through /studio/api (StudioController). Everything is edited in memory; "Save & reload" writes it in one go.
import { html, render, Component } from './vendor/htm-preact.js';
import { toks, pathParts, sampleItem, flowOverview } from './flow-fields.js';

const C = { in: 'oklch(0.56 0.13 255)', call: 'oklch(0.62 0.17 42)', step: 'oklch(0.53 0.15 300)', out: 'oklch(0.55 0.12 160)', err: 'oklch(0.57 0.19 25)', flow: 'oklch(0.45 0.02 260)', java: 'oklch(0.7 0.13 85)', sql: 'oklch(0.52 0.12 200)', file: 'oklch(0.55 0.14 135)', tf: 'oklch(0.5 0.13 330)', cond: 'oklch(0.5 0.14 285)' };
const MC = { GET: 'oklch(0.52 0.11 160)', POST: 'oklch(0.6 0.17 42)', PUT: 'oklch(0.52 0.13 255)', PATCH: 'oklch(0.5 0.15 300)', DELETE: 'oklch(0.55 0.19 25)' };
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const MONO = "'Geist Mono',ui-monospace,Menlo,monospace";
const TOKEN_KEY = 'gw.studio.token';

let seq = 0;
const uid = p => p + (++seq);
const clone = v => JSON.parse(JSON.stringify(v));
const str = v => (v === null || v === undefined ? '' : String(v));
const int = v => (str(v).trim() === '' ? null : parseInt(v, 10));
const nn = v => (v === '' ? null : v);
const storage = {
  get(k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { v == null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch (e) { /* private mode */ } }
};

// ---------- API document <-> editor model ----------
const ruleIn = r => ({ id: uid('r'), type: r.type || 'BODY', target: str(r.target), source: str(r.source), constant: str(r.constant), def: str(r.defaultValue), lookup: str(r.lookup), conv: str(r.converter), fh: str(r.fieldHandler), required: !!r.required,
  em: str(r.errorMap), emWhere: (r.errorMapWhere || []).map(w => ({ field: str(w.field), input: str(w.source || w.value), template: w.match === 'template' })), emOut: str(r.errorMapOutput), emFill: !!r.errorMapFill, emIndex: r.errorMapIndex ? String(r.errorMapIndex) : '' });
/**
 * An error map's JSON text, read once per text: the entries' field names (in first-seen order), the entry count and
 * the problem when it is not a JSON array of objects.
 */
const emCache = new Map();
function emInfo(text) {
  const t = String(text || ''); if (emCache.has(t)) return emCache.get(t);
  let info;
  try {
    const d = JSON.parse(t);
    if (!Array.isArray(d)) info = { err: 'must be a JSON array of objects ([{...}, {...}])', count: 0, fields: [] };
    else {
      const fields = []; const seen = new Set(); let bad = 0;
      d.forEach(e => { if (!e || typeof e !== 'object' || Array.isArray(e)) { bad++; return; } Object.keys(e).forEach(k => { if (!seen.has(k)) { seen.add(k); fields.push(k); } }); });
      info = { err: bad ? bad + ' entr' + (bad === 1 ? 'y is' : 'ies are') + ' not an object' : '', count: d.length, fields };
    }
  } catch (e) { info = { err: 'not valid JSON: ' + e.message, count: 0, fields: [] }; }
  if (emCache.size > 20) emCache.clear();
  emCache.set(t, info); return info;
}
/** An error map condition's input: a context path when it starts with $., otherwise a constant. */
const emCond = w => ({ ...(/^\$\./.test(String(w.input || '').trim()) ? { field: w.field, source: w.input.trim(), value: null } : { field: w.field, source: null, value: w.input }), match: w.template ? 'template' : null });
/**
 * How a response's HTTP status is set: a STATUS rule passing a step's status through ({ step }), another STATUS rule
 * ({ custom }), or null for the response's fixed status.
 */
function statusFrom(rules) {
  const r = (rules || []).find(x => x.type === 'STATUS');
  if (!r) return null;
  const m = /^\$\.steps\.([^.\[]+)\.status$/.exec(r.source || '');
  return m ? { step: m[1], rule: r } : { custom: true, rule: r };
}
/** "200", "← profile" (the step's status passed through) or "STATUS rule". */
/** The reserved response "additionalInfo": its rules build SNAP additionalInfo; it is never answered, so it has no status. */
const isInfoResp = r => r.name === 'additionalInfo';
const statusText = (rules, fixed) => { const x = statusFrom(rules); return x ? (x.step ? '← ' + x.step : 'STATUS rule') : String(fixed || 200); };
/** Passes {@code step}'s HTTP status through (its STATUS rule is created or re-pointed), or with '' uses the fixed status. */
function setStatusFrom(rules, step) {
  const i = rules.findIndex(x => x.type === 'STATUS');
  if (!step) { if (i >= 0) rules.splice(i, 1); return; }
  const source = '$.steps.' + step + '.status';
  if (i >= 0) { rules[i].source = source; rules[i].constant = ''; }
  else rules.unshift({ id: uid('r'), type: 'STATUS', target: 'status', source, constant: '', def: '', lookup: '', conv: '', fh: '', required: false });
}
const ruleOut = r => ({ type: r.type, target: r.target, source: r.em ? null : nn(r.source), constant: r.em || r.source ? null : nn(r.constant), defaultValue: nn(r.def), lookup: nn(r.lookup), converter: nn(r.conv), fieldHandler: nn(r.fh), required: r.required,
  errorMap: nn(r.em), errorMapWhere: r.em ? (r.emWhere || []).map(emCond) : [], errorMapOutput: r.em ? nn(r.emOut) : null, errorMapFill: !!(r.em && r.emFill), errorMapIndex: r.em && int(r.emIndex) > 0 ? int(r.emIndex) : null });

/** CHECK kinds of a flow's request validation (gw_flow.request_validation), with what each one needs. */
const RV_KINDS = ['REQUIRED', 'ENUM', 'LOOKUP', 'PATTERN', 'LENGTH', 'RANGE', 'EXPR'];
/** gw_flow.request_validation (JSON) → the Studio draft: order, checks (values as comma text) and schemaBy rows. */
const rvIn = v => {
  if (typeof v === 'string') return { order: 'CHECKS_FIRST', checks: [], byField: '', by: [], raw: v };
  const o = v && typeof v === 'object' ? v : {};
  const by = o.schemaBy || {};
  return { order: o.order || 'CHECKS_FIRST', raw: null,
    checks: (o.checks || []).map(c => ({ id: uid('v'), field: str(c.field), check: str(c.check || 'REQUIRED').toUpperCase(), values: (c.values || []).join(', '), lookup: str(c.lookup), pattern: str(c.pattern),
      min: c.min == null ? '' : String(c.min), max: c.max == null ? '' : String(c.max), expr: str(c.expr), message: str(c.message), code: str(c.code), optional: !!c.optional })),
    byField: str(by.field), by: Object.keys(by.schemas || {}).map(k => ({ id: uid('b'), value: k, schema: str(by.schemas[k]) })) };
};
const numOrText = t => (t === '' || t == null ? null : (isNaN(Number(t)) ? t : Number(t)));
/** The draft back to the column's JSON; null when there is nothing (no checks, no schemaBy). */
const rvOut = rv => {
  if (!rv) return null;
  if (rv.raw) return rv.raw;
  const checks = rv.checks.map(c => {
    const o = { check: c.check };
    if (c.check !== 'EXPR') o.field = c.field;
    if (c.check === 'ENUM') o.values = c.values.split(',').map(x => x.trim()).filter(x => x !== '');
    if (c.check === 'LOOKUP') o.lookup = c.lookup;
    if (c.check === 'PATTERN') o.pattern = c.pattern;
    if (c.check === 'LENGTH' || c.check === 'RANGE') { if (c.min !== '') o.min = numOrText(c.min); if (c.max !== '') o.max = numOrText(c.max); }
    if (c.check === 'EXPR') o.expr = c.expr;
    if (c.message) o.message = c.message;
    if (c.code) o.code = c.code;
    if (c.optional && c.check !== 'REQUIRED' && c.check !== 'EXPR') o.optional = true;
    return o;
  });
  const rows = rv.by.filter(b => b.value !== '' || b.schema !== '');
  if (!checks.length && !rows.length && !rv.byField) return null;
  const out = {};
  if (rv.order === 'SCHEMA_FIRST') out.order = 'SCHEMA_FIRST';
  if (checks.length) out.checks = checks;
  if (rv.byField || rows.length) { const schemas = {}; rows.forEach(b => { schemas[b.value] = b.schema; }); out.schemaBy = { field: rv.byField, schemas }; }
  return out;
};

function fromApi(c) {
  const lookups = {};
  c.lookups.forEach(l => { lookups[l.code] = l.entries.map(e => ({ src: str(e.source), tgt: str(e.target) })); });
  return {
    flows: c.flows.map(f => ({
      code: str(f.code), name: str(f.name), method: f.method || 'GET', path: str(f.path), reqSchema: str(f.requestSchema), respSchema: str(f.responseSchema),
      reqHandler: str(f.requestHandler), respHandler: str(f.responseHandler), errorHandler: str(f.errorHandler), successStatus: str(f.successStatus || 200),
      timeout: str(f.timeoutMs), audit: f.auditMode || 'INHERIT', validation: f.schemaValidation || 'BOTH', enabled: f.enabled, application: str(f.application) || 'DEFAULT', serviceCode: str(f.serviceCode), rv: rvIn(f.requestValidation),
      steps: f.steps.map(s => ({ id: uid('s'), name: str(s.name), order: s.order, target: str(s.targetSystem), method: s.method || 'GET', path: str(s.path), onFailure: s.onFailure || 'STOP',
        timeout: str(s.timeoutMs), condition: str(s.condition), success: str(s.success), reqHandler: str(s.requestHandler), respHandler: str(s.responseHandler),
        respSchema: str(s.responseSchema), respValidation: s.responseValidation || 'INHERIT', bodyCodec: str(s.bodyCodec), enabled: s.enabled, rules: s.rules.map(ruleIn), sql: s.sql == null ? null : String(s.sql), bodyTemplate: str(s.bodyTemplate), nextOk: str(s.nextOnSuccess), nextFail: str(s.nextOnFailure), example: str(s.responseExample), cases: (s.cases || []).map(c => ({ id: uid('c'), when: str(c.when), then: str(c.then), label: str(c.label), builder: c.builder || null })) })),
      response: f.response.map(ruleIn),
      responses: (f.responses || []).map(r => ({ id: uid('o'), name: str(r.name), status: str(r.status || 200), description: str(r.description), rules: (r.rules || []).map(ruleIn) }))
    })),
    targets: c.targets.map(t => ({ code: str(t.code), base: str(t.baseUrl), connect: str(t.connectTimeoutMs), read: str(t.readTimeoutMs), bodyCodec: str(t.bodyCodec), enabled: t.enabled, headers: t.headers.map(h => ({ n: str(h.name), v: str(h.value) })),
      tls: { mode: (t.tls && t.tls.mode) || 'VERIFY', trust: str(t.tls && t.tls.trustStore), trustPw: str(t.tls && t.tls.trustStorePassword), key: str(t.tls && t.tls.keyStore), keyPw: str(t.tls && t.tls.keyStorePassword) } })),
    lookups,
    applications: (c.applications || []).map(a => ({ code: str(a.code), name: str(a.name), description: str(a.description) })),
    schemas: (c.schemas || []).map(x => ({ code: str(x.code), desc: str(x.description), text: str(x.text) })),
    errorMaps: (c.errorMaps || []).map(x => ({ code: str(x.code), desc: str(x.description), text: str(x.text) })),
    storages: (c.storages || []).map(x => ({ code: str(x.code), type: (x.type || 'LOCAL').toUpperCase(), baseDir: str(x.baseDir), bucket: str(x.bucket), prefix: str(x.prefix), region: str(x.region), endpoint: str(x.endpoint),
      pathStyle: !!x.pathStyle, accessKey: str(x.accessKey), secretKey: str(x.secretKey), allowedTypes: str(x.allowedTypes), maxSize: str(x.maxSize), enabled: x.enabled !== false }))
  };
}

/** JSON schema texts by code (from the draft), so sample data can follow a flow's request schema. */
let SCHEMA_TEXT = {};
/** {code, frag} of a reference to another gateway schema ({"$ref": "gw:CODE#/$defs/x"}), else null. */
const gwRef = ref => typeof ref === 'string' && ref.startsWith('gw:') ? { code: ref.slice(3).split('#')[0], frag: ref.includes('#') ? ref.slice(ref.indexOf('#') + 1) : '' } : null;
/** The parsed schema of a code (SCHEMA_TEXT), undefined when missing or invalid. */
const gwDoc = code => { try { return JSON.parse(SCHEMA_TEXT[code]); } catch (e) { return undefined; } };
/** The node a JSON pointer (/$defs/x) points to in doc. */
const atPointer = (doc, frag) => frag.split('/').filter(Boolean).map(k => k.replace(/~1/g, '/').replace(/~0/g, '~')).reduce((n, k) => (n == null ? n : n[k]), doc);
/** Whether a schema text references code with gw:code. */
const refsTo = (text, code) => String(text || '').includes('"gw:' + code + '"') || String(text || '').includes('"gw:' + code + '#');
/**
 * A sample value per field of a JSON schema, placed under {@code base} (e.g. $.request.body); depth-limited (which also
 * ends reference cycles). gw:CODE references are followed; oneOf / anyOf / allOf merge every option's fields.
 */
function schemaSample(ctx, schema, base, lookups, depth = 0, root = schema) {
  if (!schema || typeof schema !== 'object' || depth > 6) return;
  if (schema.$ref && /^#\/(\$defs|definitions)\//.test(schema.$ref)) { const k = schema.$ref.split('/'); return schemaSample(ctx, (root[k[1]] || {})[k[2]], base, lookups, depth + 1, root); }
  const gw = gwRef(schema.$ref);
  if (gw) { const doc = gwDoc(gw.code); return schemaSample(ctx, atPointer(doc, gw.frag), base, lookups, depth + 1, doc); }
  const options = ['oneOf', 'anyOf', 'allOf'].flatMap(x => (Array.isArray(schema[x]) ? schema[x] : []));
  if (options.length) {
    options.forEach(o => schemaSample(ctx, o, base, lookups, depth + 1, root));
    if (!schema.properties && !schema.type) return;
  }
  const type = Array.isArray(schema.type) ? schema.type.find(x => x !== 'null') : schema.type;
  if (type === 'object' || schema.properties) {
    Object.entries(schema.properties || {}).forEach(([k, sub]) => schemaSample(ctx, sub, base + (/^[A-Za-z0-9_]+$/.test(k) ? '.' + k : "['" + k + "']"), lookups, depth + 1, root));
    return;
  }
  if (type === 'array') return schemaSample(ctx, schema.items || { type: 'string' }, base + '[*]', lookups, depth + 1, root);
  const key = (/([A-Za-z0-9_]+)\W*$/.exec(base) || [])[1] || 'value';
  const ex = Array.isArray(schema.examples) && schema.examples.length ? schema.examples[0] : schema.example !== undefined ? schema.example : schema.default !== undefined ? schema.default
    : schema.const !== undefined ? schema.const : Array.isArray(schema.enum) && schema.enum.length ? schema.enum[0] : undefined;
  const v = ex !== undefined ? ex : type === 'integer' ? (/id$/i.test(key) ? 1 : 10) : type === 'number' ? 1500.5 : type === 'boolean' ? true
    : schema.format === 'date' ? '2026-10-09' : schema.format === 'date-time' ? '2026-10-09T14:30:00Z' : schema.format === 'email' ? 'budi@example.com' : guess(key, null, lookups);
  place(ctx, '$.' + base.replace(/^\$\./, ''), v);
}

/** Sections of the CONTEXT tree where a developer can add a field the client sends. */
const ADDABLE = {
  '$.request.headers': { what: 'header', placeholder: 'x-customer-id', re: /^[A-Za-z0-9-]+$/, invalid: 'Letters, digits and -.',
    hint: st => (st && !isSql(st) && !isStore(st) ? 'Forwarded as the same HEADER.' : 'Copied into a field.') },
  '$.request.path': { what: 'path variable', placeholder: 'customerId', re: /^[A-Za-z][A-Za-z0-9_]*$/, invalid: 'Letters, digits and _.',
    hint: () => 'Also appended to the flow path as /{name} if it is not there.' },
  '$.request.query': { what: 'query parameter', placeholder: 'page', re: /^[A-Za-z0-9_.-]+$/, invalid: 'Letters, digits, _ . and -.',
    hint: st => (st && !isSql(st) && !isStore(st) ? 'Forwarded as the same QUERY parameter.' : 'Copied into a field.') },
  '$.request.body': { what: 'body field', placeholder: 'customer.name or items[*].sku', re: /^[A-Za-z_][A-Za-z0-9_]*(\[\*\])?(\.[A-Za-z_][A-Za-z0-9_]*(\[\*\])?)*$/, invalid: 'Names with . for nesting and [*] for lists.',
    hint: () => 'Copied to the same place. A request schema adds its fields here on its own.' }
};

/** Names of gateway.storages (from the catalog): a step whose target is one of them is a file storage step. */
let STORE_NAMES = new Set();
const isStore = s => !isSql(s) && STORE_NAMES.has(s.target);
/** What a sample upload looks like at $.request.files.<field>. */
// base64 / text are the content, built by the server only when a rule or template reads them (e.g. to send the file on in JSON)
const fileSample = field => ({ field, filename: 'sample.pdf', contentType: 'application/pdf', size: 24680, sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', base64: 'JVBERi0xLjcKJcfsj6IK…', text: '%PDF-1.7 …' });
/** The form field of a step's file rule ($.file <- $.request.files.<field>). */
/**
 * Where a pass-through (COPY) rule writes the field it copies: its path inside the body it comes from
 * ($.steps.<step>.body.a.b or $.request.body.a.b → $.a.b); null when the path is not a field of such a body.
 */
const copyTarget = path => { const m = /^\$\.(?:request|steps\.[A-Za-z0-9_-]+)\.body((?:\.|\[).+)$/.exec(path || ''); return m ? '$' + m[1] : null; };
/** True when rule path b is path a or inside it ($.x.y is inside $.x, $.x[*].y inside $.x[*] and $.x). */
const pathWithin = (a, b) => b === a || b.startsWith(a + '.') || b.startsWith(a + '[');
const fileField = st => { const r = st.rules.find(x => x.type === 'BODY' && x.target === '$.file'); const m = r && /^\$\.request\.files\.([A-Za-z0-9_-]+)$/.exec(r.source || ''); return m ? m[1] : ''; };

/** A database query step (it has SQL; may be empty while being written). */
const isSql = s => s.sql != null;
/** A transform step re-maps what the flow has so far (request + earlier steps) into $.steps.<name>.body; it calls nothing. */
const isTransform = s => !isSql(s) && s.target === 'TRANSFORM';
/** A condition step checks values and routes: the first true case chooses where the flow goes; it calls nothing. */
const isCondition = s => !isSql(s) && s.target === 'CONDITION';
/** Steps that call nothing (no method, path, codec, template, example). */
const isLocal = s => isTransform(s) || isCondition(s);
/** The distinct :name parameters of a SQL text, skipping literals, quoted names, comments and :: casts (like the server). */
function sqlParams(sql) {
  const out = []; const re = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|::|:([A-Za-z_]\w*)/g; let m;
  while ((m = re.exec(String(sql || '')))) if (m[1] && !out.includes(m[1])) out.push(m[1]);
  return out;
}

/** Column names of the first SELECT list (alias, quoted alias, or the column itself); '*' and expressions without an alias are skipped. */
function sqlColumns(sql) {
  const s = String(sql || '').replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  const m = /\bselect\s+(?:distinct\s+)?([\s\S]*?)\bfrom\b/i.exec(s); if (!m) return [];
  const items = []; let depth = 0, cur = '', q = null;
  for (const ch of m[1]) {
    if (q) { cur += ch; if (ch === q) q = null; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === '(') depth++; if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { items.push(cur); cur = ''; } else cur += ch;
  }
  items.push(cur);
  const cols = [];
  items.map(x => x.trim()).forEach(x => {
    const a = /\bas\s+"([^"]+)"\s*$/i.exec(x) || /\bas\s+([A-Za-z_]\w*)\s*$/i.exec(x) || /\s"([^"]+)"\s*$/.exec(x) || /(?:^|\.)([A-Za-z_]\w*)\s*$/.exec(x);
    // unquoted names come back lower case (PostgreSQL folds them; Oracle's upper case is lowered by the gateway)
    const name = a && (/"/.test(a[0]) ? a[1] : a[1].toLowerCase());
    if (name && !cols.includes(name)) cols.push(name);
  });
  return cols;
}
/** Parameters that usually hold numbers: path/query values are text, and PostgreSQL will not compare text with a number column. */
const numericParam = p => /(^id$|Id$|_id$|^(limit|offset|page|size|count|amount|year|month|day)$)/i.test(p);

// ---------- converters: spec <-> fields ----------
/** Splits a converter spec on ':' honouring the \\: escape (like the server). */
function convSplit(spec) {
  const parts = []; let cur = ''; const s = String(spec || '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === ':') { cur += ':'; i++; } else if (s[i] === ':') { parts.push(cur); cur = ''; } else cur += s[i];
  }
  parts.push(cur); return parts;
}
/** Builds a spec, escaping ':' inside arguments (HH:mm:ss) and dropping empty optional trailing ones. */
function convJoin(name, args) {
  const a = [...args]; while (a.length && a[a.length - 1] === '' && (CONV[name] || { args: [] }).args[a.length - 1]?.optional) a.pop();
  return [name, ...a.map(x => String(x).replace(/:/g, '\\:'))].join(':');
}
const CONV = {
  TO_STRING: { label: 'To text', args: [], sample: '123' },
  TO_NUMBER: { label: 'To number', args: [], sample: '00123' },
  TO_BOOLEAN: { label: 'To true / false', args: [], sample: 'Y', hint: 'TRUE, Y, YES, 1 → true; FALSE, N, NO, 0 → false' },
  TRIM: { label: 'Trim spaces', args: [], sample: '  abc  ' },
  UPPER: { label: 'Upper case', args: [], sample: 'abc' },
  LOWER: { label: 'Lower case', args: [], sample: 'ABC' },
  PAD_LEFT: { label: 'Pad left', args: [{ label: 'Total length', kind: 'int', def: '12' }, { label: 'Pad character', kind: 'char', def: '0' }], sample: '12345', hint: 'Longer values are left as they are.' },
  PAD_RIGHT: { label: 'Pad right', args: [{ label: 'Total length', kind: 'int', def: '12' }, { label: 'Pad character', kind: 'char', def: ' ' }], sample: 'ABC', hint: 'Longer values are left as they are.' },
  SUBSTRING: { label: 'Part of the text', args: [{ label: 'From position (0 = first character)', kind: 'int', def: '0' }, { label: 'To position (not included; empty = to the end)', kind: 'int', def: '6', optional: true }], sample: '1234567890', hint: 'Positions start at 0: SUBSTRING 0..6 keeps the first 6 characters.' },
  DATE_FORMAT: { label: 'Date / time format', args: [{ label: 'From format (what comes in)', kind: 'date', def: 'yyyyMMdd' }, { label: 'To format (what goes out)', kind: 'date', def: 'dd/MM/yyyy' }], sample: '20261009' },
  DECIMAL_SCALE: { label: 'Decimal places', args: [{ label: 'Decimal places (rounded half up)', kind: 'int', def: '2' }], sample: '1500.456' }
};
const DATE_PRESETS = [['yyyyMMdd', '20261009'], ['ddMMyyyy', '09102026'], ['MMddyyyy', '10092026'], ['yyyy-MM-dd', '2026-10-09'], ['dd/MM/yyyy', '09/10/2026'], ['MM/dd/yyyy', '10/09/2026'], ['dd-MM-yyyy', '09-10-2026'],
  ['dd MMM yyyy', '09 Oct 2026'], ['yyMMdd', '261009'], ['yyyyMMddHHmmss', '20261009143005'], ['yyyy-MM-dd HH:mm:ss', '2026-10-09 14:30:05'], ["yyyy-MM-dd'T'HH:mm:ss", '2026-10-09T14:30:05'], ['dd/MM/yyyy HH:mm', '09/10/2026 14:30'], ['HHmmss', '143005'], ['HH:mm:ss', '14:30:05']];
/** Short readable form for the chip on a rule. */
function convLabel(spec) {
  const [n, ...a] = convSplit(spec); const name = n.trim().toUpperCase();
  if (name === 'DATE_FORMAT') return 'DATE ' + (a[0] || '?') + ' → ' + (a[1] || '?');
  if (name === 'PAD_LEFT' || name === 'PAD_RIGHT') return name + ' ' + (a[0] || '?') + " · '" + (a[1] ?? '') + "'";
  if (name === 'SUBSTRING') return 'SUBSTRING ' + (a[0] || '0') + '..' + (a[1] || 'end');
  if (name === 'DECIMAL_SCALE') return 'DECIMAL ' + (a[0] || '?') + ' places';
  return spec;
}

/** A body template's format, as the server decides it: XML (starts with <), JSON ({ or [), or text. */
const templateKind = t => { const s = String(t || '').trimStart(); return s.startsWith('<') ? 'xml' : s.startsWith('{') || s.startsWith('[') ? 'json' : 'text'; };
/** Reads $.a.b[0] style paths from an object; undefined when missing. */
function readPath(root, path) { let o = root; for (const k of toks('$.' + path)) { if (o == null) return undefined; o = o[k === '*' ? 0 : k]; } return o; }
/** The body template filled from a sample context, like the server does (for the live preview). */
function renderTemplate(text, ctx, body) {
  const kind = templateKind(text);
  const esc = v => kind === 'xml' ? v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;') : kind === 'json' ? JSON.stringify(v).slice(1, -1) : v;
  return String(text || '').replace(/\$\{([^}]*)\}/g, (m, expr) => {
    const i = expr.indexOf(':'); const path = (i < 0 ? expr : expr.slice(0, i)).trim(); const def = i < 0 ? '' : expr.slice(i + 1);
    const v = path.startsWith('body') ? readPath({ body }, path) : readPath(ctx, path);
    if (kind === 'json' && v != null && typeof v === 'object') return JSON.stringify(v);
    return esc(v == null ? def : typeof v === 'object' ? JSON.stringify(v) : String(v));
  });
}
/** The ${...} placeholders of a template, in order, distinct. */
const templateSlots = t => [...new Set((String(t || '').match(/\$\{[^}]*\}/g) || []).map(x => x.slice(2, -1).trim()))];

function toApi(cfg) {
  return {
    flows: cfg.flows.map(f => ({
      code: f.code, name: nn(f.name), method: f.method, path: f.path, requestSchema: nn(f.reqSchema), responseSchema: nn(f.respSchema), requestHandler: nn(f.reqHandler),
      responseHandler: nn(f.respHandler), errorHandler: nn(f.errorHandler), successStatus: int(f.successStatus) || 200, timeoutMs: int(f.timeout), auditMode: f.audit, schemaValidation: f.validation && f.validation !== 'BOTH' ? f.validation : null, enabled: f.enabled, application: nn(f.application), serviceCode: nn(f.serviceCode), requestValidation: rvOut(f.rv),
      steps: [...f.steps].sort((a, b) => a.order - b.order).map(s => ({ name: s.name, order: s.order, targetSystem: s.target, method: isSql(s) || isLocal(s) ? null : s.method, path: isSql(s) || isLocal(s) ? null : s.path, sql: isSql(s) ? s.sql : null, bodyTemplate: isSql(s) || isStore(s) || isCondition(s) ? null : nn(s.bodyTemplate), condition: nn(s.condition), success: nn(s.success),
        onFailure: s.onFailure, timeoutMs: int(s.timeout), responseSchema: nn(s.respSchema), responseValidation: s.respValidation && s.respValidation !== 'INHERIT' && !isCondition(s) ? s.respValidation : null, requestHandler: nn(s.reqHandler), responseHandler: nn(s.respHandler), bodyCodec: nn(s.bodyCodec),
        enabled: s.enabled, rules: s.rules.map(ruleOut), nextOnSuccess: nn(s.nextOk), nextOnFailure: nn(s.nextFail), responseExample: isSql(s) || isStore(s) || isLocal(s) ? null : nn(s.example), cases: isCondition(s) ? (s.cases || []).map(c => ({ when: c.when, then: c.then, label: nn(c.label), builder: c.builder || null })) : [] })),
      response: f.response.map(ruleOut),
      responses: (f.responses || []).map(r => ({ name: r.name, status: int(r.status) || 200, description: nn(r.description), rules: r.rules.map(ruleOut) }))
    })),
    targets: cfg.targets.map(t => ({ code: t.code, baseUrl: t.base, connectTimeoutMs: int(t.connect), readTimeoutMs: int(t.read), bodyCodec: nn(t.bodyCodec), enabled: t.enabled !== false, headers: t.headers.map(h => ({ name: h.n, value: h.v })),
      tls: tlsOut(t.tls) })),
    lookups: Object.keys(cfg.lookups).map(code => ({ code, entries: cfg.lookups[code].map(r => ({ source: r.src, target: r.tgt })) })),
    schemas: cfg.schemas.map(x => ({ code: x.code, description: nn(x.desc), text: x.text })),
    errorMaps: (cfg.errorMaps || []).map(x => ({ code: x.code, description: nn(x.desc), text: x.text })),
    applications: (cfg.applications || []).map(a => ({ code: a.code, name: nn(a.name), description: nn(a.description) })),
    storages: (cfg.storages || []).map(x => ({ code: x.code, type: x.type, baseDir: nn(x.baseDir), bucket: nn(x.bucket), prefix: nn(x.prefix), region: nn(x.region), endpoint: nn(x.endpoint), pathStyle: !!x.pathStyle,
      accessKey: nn(x.accessKey), secretKey: nn(x.secretKey), allowedTypes: nn(x.allowedTypes), maxSize: nn(x.maxSize), enabled: x.enabled !== false }))
  };
}

const TLS0 = { mode: 'VERIFY', trust: '', trustPw: '', key: '', keyPw: '' };
/** VERIFY sends nothing; INSECURE no stores; CUSTOM its stores. */
function tlsOut(t) {
  const x = t || TLS0;
  if (x.mode === 'CUSTOM') return { mode: 'CUSTOM', trustStore: nn(x.trust), trustStorePassword: nn(x.trustPw), keyStore: nn(x.key), keyStorePassword: nn(x.keyPw) };
  return { mode: x.mode === 'INSECURE' ? 'INSECURE' : null, trustStore: null, trustStorePassword: null, keyStore: null, keyStorePassword: null };
}

// ---------- JSON paths and sample data (toks: flow-fields.js) ----------
function place(root, path, value) {
  const parts = pathParts(path); const t = parts.map(x => x.k); if (!t.length || !['request', 'steps'].includes(t[0])) return;
  let o = root;
  for (let i = 0; i < t.length; i++) {
    // a filter gets a sample item of its own, with the values it asks for, so the preview finds it
    const k = parts[i].where ? sampleItem(o, parts[i].where) : t[i] === '*' ? 0 : t[i]; const last = i === t.length - 1;
    if (last) { if (o[k] === undefined) o[k] = value; return; }
    const nextArr = t[i + 1] === '*' || typeof t[i + 1] === 'number';
    // an empty placeholder (a step body starts as {}) takes the shape the path needs, e.g. a list response
    const empty = o[k] != null && typeof o[k] === 'object' && !Object.keys(o[k]).length && Array.isArray(o[k]) !== nextArr;
    if (o[k] == null || typeof o[k] !== 'object' || empty) o[k] = nextArr ? [] : {};
    o = o[k];
  }
}
function datefmt(pattern) {
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  const v = { yyyy: d.getFullYear(), MM: p(d.getMonth() + 1), dd: p(d.getDate()), HH: '09', mm: '30', ss: '00' };
  return pattern.replace(/yyyy|MM|dd|HH|mm|ss|'([^']*)'/g, (tk, q) => (q !== undefined ? q : v[tk]));
}
function guess(key, rule, lookups) {
  const conv = rule && rule.conv || '';
  if (/^DATE_FORMAT:/.test(conv)) return datefmt(conv.split(/(?<!\\):/)[1] || 'yyyyMMdd');
  if (/^TO_NUMBER/.test(conv) && /(^id$|Id$|_id$|^(limit|offset|page|size|count)$)/i.test(key)) return /^(limit|size|count)$/i.test(key) ? '10' : '1';
  if (/^(TO_NUMBER|DECIMAL_SCALE)/.test(conv)) return '1500.00';
  if (/^TO_BOOLEAN/.test(conv)) return 'Y';
  if (rule && rule.lookup && lookups[rule.lookup]) { const e = lookups[rule.lookup].find(r => r.src !== '*'); if (e) return e.src; }
  if (/amount|amt|bal/i.test(key)) return '1500.00';
  if (/date|dt$/i.test(key)) return datefmt('yyyyMMdd');
  if (/e-?mail/i.test(key)) return 'budi@example.com';
  if (/phone|mobile|msisdn/i.test(key)) return '081234567890';
  if (/^user_?name$|login/i.test(key)) return 'budi.santoso';
  if (/name/i.test(key)) return 'BUDI SANTOSO';
  if (/^ref|ref(no)?$/i.test(key)) return 'REF' + datefmt('yyyyMMdd') + '0001';
  if (/(responsecode|rc)$/i.test(key)) return '00';
  if (/acc(t|ount)?(no|number)?$/i.test(key)) return '1001';
  if (/(^id$|Id$|_id$)/.test(key)) return '1';
  if (/^(limit|size|count)$/i.test(key)) return '10';
  return 'sample-' + key;
}
/** A context with a value at every path the flow's rules and expressions read. */
function synthSample(f, lookups) {
  const ctx = { request: { headers: {}, path: {}, query: {}, body: {} }, steps: {} };
  // a path variable gets the sample its rule expects (e.g. a number when the rule converts it with TO_NUMBER)
  const allRules = [...f.steps.flatMap(s => s.rules), ...f.response, ...(f.responses || []).flatMap(r => r.rules)];
  (f.path.match(/\{([^}]+)\}/g) || []).forEach(v => { const k = v.slice(1, -1); ctx.request.path[k] = guess(k, allRules.find(r => r.source === '$.request.path.' + k) || null, lookups); });
  f.steps.forEach(s => {
    if (isStore(s)) { ctx.steps[s.name] = { outcome: 'SUCCESS', headers: {}, body: s.method === 'DELETE' ? { storage: s.target, key: '2026/10/sample.pdf', deleted: true } : { storage: s.target, key: '2026/10/0b6c-sample.pdf', location: 'file:/data/files/2026/10/0b6c-sample.pdf', filename: 'sample.pdf', contentType: 'application/pdf', size: 24680, sha256: fileSample('x').sha256 } }; return; }
    if (isCondition(s)) { ctx.steps[s.name] = { outcome: 'SUCCESS', headers: {}, body: { matched: (s.cases[0] && s.cases[0].label) || 'case 1', case: 1, route: (s.cases[0] && s.cases[0].then) || '' } }; return; }
    if (isTransform(s)) {
      ctx.steps[s.name] = { outcome: 'SUCCESS', headers: {}, body: {} };
      s.rules.forEach(r => { if ((r.type === 'BODY' || r.type === 'COPY') && /^\$(\.|\[|$)/.test(r.target || '')) { const tk = toks(r.target).filter(x => typeof x === 'string' && x !== '*'); place(ctx, '$.steps.' + s.name + '.body' + r.target.slice(1), r.constant !== '' && r.constant != null ? r.constant : guess(String(tk[tk.length - 1] || 'value'), r, lookups)); } });
      return;
    }
    if (!isSql(s)) {
      ctx.steps[s.name] = { outcome: 'SUCCESS', status: 200, headers: {}, body: {} };
      // what the downstream answers: the step's response schema, then its example (both only describe; rules add the rest)
      if (s.respSchema && SCHEMA_TEXT[s.respSchema]) { try { schemaSample(ctx, JSON.parse(SCHEMA_TEXT[s.respSchema]), '$.steps.' + s.name + '.body', lookups); } catch (e) { /* invalid schema: shown on Schemas */ } }
      if (s.example) { try { const ex = JSON.parse(s.example); ctx.steps[s.name].body = ex !== null && typeof ex === 'object' ? ex : { value: ex }; } catch (e) { /* invalid example: shown in the inspector */ } }
      return;
    }
    const row = {}; sqlColumns(s.sql).forEach(c => { row[c] = guess(c, null, lookups); });
    ctx.steps[s.name] = { outcome: 'SUCCESS', headers: {}, body: { rows: Object.keys(row).length ? [row] : [], rowCount: 1, truncated: false } };
  });
  // the flow's request schema describes the body: every property is a field to drag
  if (f.reqSchema && SCHEMA_TEXT[f.reqSchema]) { try { schemaSample(ctx, JSON.parse(SCHEMA_TEXT[f.reqSchema]), '$.request.body', lookups); } catch (e) { /* invalid schema text: shown on Schemas */ } }
  const all = [...f.steps.flatMap(s => s.rules), ...f.response, ...(f.responses || []).flatMap(r => r.rules)];
  // an uploaded file is an object (filename, contentType, size, sha256), not a leaf value
  const files = () => all.forEach(r => { const m = /^\$\.request\.files\.([A-Za-z0-9_-]+)/.exec(r.source || ''); if (m) { ctx.request.files = ctx.request.files || {}; ctx.request.files[m[1]] = fileSample(m[1]); } });
  all.forEach(r => { if (r.source) { const t = toks(r.source).filter(x => typeof x === 'string' && x !== '*'); place(ctx, r.source, guess(t[t.length - 1] || 'value', r, lookups)); } });
  // what body templates read is part of the request too
  f.steps.forEach(s => templateSlots(s.bodyTemplate).forEach(x => { const p = x.split(':')[0].trim(); if (/^(request|steps)\./.test(p)) { const tk = toks('$.' + p); place(ctx, '$.' + p, guess(String(tk[tk.length - 1]), null, lookups)); } }));
  f.steps.forEach(s => [s.condition, s.success].forEach(e => (String(e || '').match(/\$\{([^}]+)\}/g) || []).forEach(x => { const p = '$.' + x.slice(2, -1); const t = toks(p); place(ctx, p, guess(String(t[t.length - 1]), null, lookups)); })));
  files();
  // error_handler RESPOND:<response>: that response maps from $.error
  if (/^RESPOND:/.test(f.errorHandler || '')) {
    const first = f.steps.find(x => !isLocal(x));
    ctx.error = { type: 'DOWNSTREAM_HTTP_ERROR', code: 'GW-502-DOWNSTREAM', status: 502, message: 'Downstream call failed', reason: 'Downstream returned HTTP 500', step: first ? first.name : 'step', details: [] };
  }
  // a transform written as a JSON template: its result is the filled template (so later steps see its fields)
  f.steps.filter(x => isTransform(x) && x.bodyTemplate).forEach(x => { try { ctx.steps[x.name].body = JSON.parse(renderTemplate(x.bodyTemplate, ctx, ctx.steps[x.name].body)); } catch (e) { /* not valid JSON yet */ } });
  return ctx;
}
const resolveEnv = b => String(b).replace(/\$\{([^}:]+)(?::([^}]*))?\}/g, (m, k, d) => (d !== undefined ? d : '<' + k + '>'));
const pretty = v => JSON.stringify(v, null, 2);
// XML on one line (as most servers send it) put one element per line; XML already on several lines is left as written
const prettyXml = t => {
  const s = String(t).trim();
  if (!s.startsWith('<') || (s.replace(/^<\?xml[^>]*\?>\s*/, '').match(/\n\s*</g) || []).length > 1) return t;
  const parts = s.replace(/>\s*</g, '><').split(/(?=<)|(?<=>)/).filter(p => p !== '');
  let depth = 0, out = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('</')) { depth = Math.max(0, depth - 1); out.push('  '.repeat(depth) + p); continue; }
    if (p.startsWith('<')) {
      const leaf = !/^<[?!]/.test(p) && !p.endsWith('/>') && i + 2 < parts.length && !parts[i + 1].startsWith('<') && parts[i + 2].startsWith('</');
      if (leaf) { out.push('  '.repeat(depth) + p + parts[i + 1] + parts[i + 2]); i += 2; continue; }
      out.push('  '.repeat(depth) + p);
      if (!/^<[?!]/.test(p) && !p.endsWith('/>')) depth++;
      continue;
    }
    if (p.trim()) out.push('  '.repeat(depth) + p.trim());
  }
  return out.join('\n');
};

// ---------- syntax highlighting (spans, never innerHTML, so payload text stays text) ----------
const HL = {
  sql: [[/--[^\n]*|\/\*[\s\S]*?\*\//, 'com'], [/'(?:[^']|'')*'/, 'str'], [/"(?:[^"]|"")*"/, 'key'], [/::/, 'pun'], [/(?<![\w:]):[A-Za-z_]\w*/, 'par'], [/\b\d+(?:\.\d+)?\b/, 'num'],
    [/\b(?:INSERT|INTO|VALUES|SELECT|FROM|WHERE|AND|OR|NOT|JOIN|INNER|LEFT|RIGHT|FULL|OUTER|CROSS|ON|AS|IN|IS|NULL|TRUE|FALSE|UPDATE|SET|DELETE|MERGE|USING|MATCHED|ORDER|BY|GROUP|HAVING|WITH|DISTINCT|LIKE|ILIKE|BETWEEN|EXISTS|CASE|WHEN|THEN|ELSE|END|UNION|ALL|ASC|DESC|NULLS|LIMIT|OFFSET|FETCH|FIRST|NEXT|ROWS?|ONLY|RETURNING|CAST)\b/i, 'kw'],
    [/\b(?:COALESCE|NVL|LOWER|UPPER|TRIM|COUNT|SUM|AVG|MIN|MAX|CONCAT|SUBSTR|SUBSTRING|TO_CHAR|TO_DATE|TO_NUMBER|NOW|CURRENT_TIMESTAMP|CURRENT_DATE|ROUND)\b/i, 'fn'],
    [/(?<=\b(?:INTO|FROM|JOIN|UPDATE)\s+)[A-Za-z_][\w.]*/, 'tbl']],
  json: [[/"(?:[^"\\\n]|\\.)*"(?=\s*:)/, 'key'], [/"(?:[^"\\\n]|\\.)*"/, 'str'], [/-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/, 'num'],
    [/\b(?:true|false|null)\b/, 'kw']],
  log: [[/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+/m, 'com'], [/\b(?:ERROR|WARN)\b/, 'err'], [/\b(?:INFO|DEBUG|TRACE)\b/, 'kw'],
    [/\[[^\]\n]{1,40}\]/, 'com'], [/"(?:[^"\\\n]|\\.)*"/, 'str'], [/\b\d{3}\b/, 'num']],
  // HTTP message: start line and headers, then a JSON (or other) body after the blank line
  http: [[/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \S+|^HTTP \d+/m, 'kw'], [/^[A-Za-z0-9-]+(?=: )/m, 'key']]
};
HL.xml = [[/<!--[\s\S]*?-->/, 'com'], [/\$\{[^}\n]*\}/, 'par'], [/"[^"\n]*"|'[^'\n]*'/, 'str'], [/<\/?[A-Za-z_][\w:.-]*|\/?>|<\?xml|\?>/, 'kw'], [/[A-Za-z_][\w:.-]*(?==)/, 'key']];
HL.template = HL.xml;
const hlRegex = {};
function tokens(text, lang) {
  const rules = HL[lang]; if (!rules) return [text];
  const re = hlRegex[lang] || (hlRegex[lang] = new RegExp(rules.map(r => '(' + r[0].source + ')').join('|'), 'g' + (lang === 'sql' ? 'i' : '') + (lang === 'log' || lang === 'http' ? 'm' : '')));
  const out = []; let last = 0; re.lastIndex = 0; let m;
  while ((m = re.exec(text))) {
    if (m[0] === '') { re.lastIndex++; continue; }
    if (m.index > last) out.push(text.slice(last, m.index));
    const g = m.findIndex((x, i) => i > 0 && x !== undefined);
    out.push(html`<span class=${'t-' + rules[g - 1][1]}>${m[0]}</span>`);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
/** Highlighted children for a <pre>: lang sql | json | log | http (an HTTP message whose body is JSON). */
const hl = (text, lang) => {
  if (text == null || text === '') return text;
  const t = String(text);
  if (t.length > 200000) return t; // too big to be worth it
  if (lang === 'http') { const i = t.indexOf('\n\n'); return i < 0 ? tokens(t, 'http') : [...tokens(t.slice(0, i + 2), 'http'), ...tokens(t.slice(i + 2), 'json')]; }
  if (lang === 'auto') { const s = t.trimStart(); return tokens(t, s.startsWith('{') || s.startsWith('[') ? 'json' : s.startsWith('<') ? 'xml' : 'plain'); }
  return tokens(t, lang);
};

/**
 * A scrolling code editor: a transparent textarea over a highlighted copy of its text. Only the lines in view (plus a
 * margin) are highlighted, so a JSON document of thousands of lines stays fast to type in and scroll. Lines do not
 * wrap, so line positions are exact.
 */
const CODE_LINE = 20; const CODE_PAD = 10; const CODE_BAR = 10;
class CodeArea extends Component {
  constructor() { super(); this.state = { top: 0, left: 0, sh: 0, ch: 0, sw: 0, cw: 0 }; }
  componentDidMount() { this.measure(); }
  componentDidUpdate() { this.measure(); }
  componentWillUnmount() { if (this.raf) cancelAnimationFrame(this.raf); }
  /** The textarea's scroll position and sizes, for the highlighted layer and the scrollbars (set only when changed). */
  measure() {
    const t = this.ta; if (!t) return;
    const n = { top: t.scrollTop, left: t.scrollLeft, sh: t.scrollHeight, ch: t.clientHeight, sw: t.scrollWidth, cw: t.clientWidth };
    if (Object.keys(n).some(k => n[k] !== this.state[k])) this.setState(n);
  }
  /** Drags a scrollbar thumb: {@code axis} 'y' or 'x'. */
  drag(e, axis) {
    e.preventDefault(); e.stopPropagation();
    const t = this.ta; const st = this.state;
    const start = axis === 'y' ? e.clientY : e.clientX; const from = axis === 'y' ? t.scrollTop : t.scrollLeft;
    const track = axis === 'y' ? st.ch : st.cw; const total = axis === 'y' ? st.sh : st.sw;
    const ratio = total / Math.max(1, track);
    const move = ev => { const d = (axis === 'y' ? ev.clientY : ev.clientX) - start; if (axis === 'y') t.scrollTop = from + d * ratio; else t.scrollLeft = from + d * ratio; };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  }
  /** A click on the track (not the thumb) pages towards it. */
  page(e, axis) {
    const t = this.ta; const r = e.currentTarget.getBoundingClientRect();
    if (axis === 'y') t.scrollTop += (e.clientY - r.top < (t.scrollTop / Math.max(1, t.scrollHeight)) * r.height ? -1 : 1) * t.clientHeight * 0.9;
    else t.scrollLeft += (e.clientX - r.left < (t.scrollLeft / Math.max(1, t.scrollWidth)) * r.width ? -1 : 1) * t.clientWidth * 0.9;
  }
  render({ value, onInput, lang = 'json', height = 520, invalid, placeholder, readOnly }, { top, left, sh, ch, sw, cw }) {
    const v = value || '';
    const lines = v.split('\n');
    const first = Math.max(0, Math.floor((top - CODE_PAD) / CODE_LINE) - 30);
    const last = Math.min(lines.length, first + Math.ceil(height / CODE_LINE) + 60);
    const box = `margin:0;padding:${CODE_PAD}px ${12 + CODE_BAR}px ${CODE_PAD + CODE_BAR}px 12px;font:12px/${CODE_LINE}px ${MONO};white-space:pre;tab-size:2`;
    const h = Math.max(8 * CODE_LINE, Math.min(height, lines.length * CODE_LINE + 2 * CODE_PAD + CODE_BAR + 6));
    const scroll = () => { if (this.raf) return; this.raf = requestAnimationFrame(() => { this.raf = 0; this.measure(); }); };
    const keys = e => {
      if (e.key !== 'Tab' || e.shiftKey || readOnly) return;
      e.preventDefault();
      const ta = e.currentTarget; const a = ta.selectionStart; const b = ta.selectionEnd;
      onInput(ta.value.slice(0, a) + '  ' + ta.value.slice(b));
      requestAnimationFrame(() => { ta.selectionStart = ta.selectionEnd = a + 2; });
    };
    // always-visible scrollbars (the native ones are hidden: macOS shows them only while scrolling)
    const showY = sh > ch + 1; const showX = sw > cw + 1;
    const ty = showY ? Math.max(28, ch * ch / sh) : 0; const yPos = showY ? (top / (sh - ch)) * (ch - ty) : 0;
    const tx = showX ? Math.max(28, cw * cw / sw) : 0; const xPos = showX ? (left / (sw - cw)) * (cw - tx) : 0;
    const thumb = 'position:absolute;border-radius:5px;background:#C9C6BC;cursor:default';
    return html`
      <div class="code-area" style=${`position:relative;height:${h}px;border:1px solid ${invalid ? 'oklch(0.75 0.12 25)' : '#E4E1D8'};border-radius:6px;background:#fff;overflow:hidden`}>
        <pre aria-hidden="true" class="code-light" style=${`${box};position:absolute;inset:0;pointer-events:none;color:#2B2D33;overflow:hidden`}><div style=${`transform:translate(${-left}px,${first * CODE_LINE - top}px)`}>${hl(lines.slice(first, last).join('\n'), lang)}</div></pre>
        <textarea ref=${el => { this.ta = el; }} class="code-ta ro-ok" readOnly=${!!readOnly} value=${v} placeholder=${placeholder} spellcheck="false" autocapitalize="off" autocomplete="off" wrap="off" onInput=${e => onInput(e.currentTarget.value)} onScroll=${scroll} onKeyDown=${keys}
          style=${`${box};position:absolute;inset:0;width:100%;height:100%;border:0;outline:none;color:transparent;caret-color:#17181C;resize:none;overflow:auto`}></textarea>
        ${showY && html`<div onMouseDown=${e => this.page(e, 'y')} style=${`position:absolute;top:2px;right:2px;bottom:${CODE_BAR + 2}px;width:${CODE_BAR - 2}px;border-radius:5px;background:#F3F1EC`}>
          <div onMouseDown=${e => this.drag(e, 'y')} title="Drag to scroll" style=${`${thumb};left:0;right:0;top:${yPos}px;height:${ty}px`}></div></div>`}
        ${showX && html`<div onMouseDown=${e => this.page(e, 'x')} style=${`position:absolute;left:2px;right:${CODE_BAR + 2}px;bottom:2px;height:${CODE_BAR - 2}px;border-radius:5px;background:#F3F1EC`}>
          <div onMouseDown=${e => this.drag(e, 'x')} title="Drag to scroll" style=${`${thumb};top:0;bottom:0;left:${xPos}px;width:${tx}px`}></div></div>`}
      </div>`;
  }
}

// ---------- JSON schemas ----------
const SCHEMA_TEMPLATE = pretty({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', required: [], properties: {} });
/** A draft 2020-12 schema that accepts {@code v}: every non-null property required, types from the values. */
function inferSchema(v) {
  if (v === null || v === undefined) return {};
  if (Array.isArray(v)) return { type: 'array', items: v.length ? inferSchema(v[0]) : {} };
  if (typeof v === 'object') {
    const properties = {}; Object.keys(v).forEach(k => { properties[k] = inferSchema(v[k]); });
    const required = Object.keys(v).filter(k => v[k] !== null);
    return required.length ? { type: 'object', required, properties } : { type: 'object', properties };
  }
  if (typeof v === 'number') return { type: Number.isInteger(v) ? 'integer' : 'number' };
  if (typeof v === 'boolean') return { type: 'boolean' };
  return { type: 'string' };
}
const schemaDoc = v => pretty({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...inferSchema(v) });
const jsonError = t => { try { JSON.parse(t); return ''; } catch (e) { return e.message; } };
/** Where a schema code is referenced: ['TRANSFER request', 'TRANSFER step debit', 'schema PAYMENT_REQUEST', ...]. */
const schemaUses = (cfg, code) => [...cfg.flows.flatMap(f => [
  ...(f.reqSchema === code ? [f.code + ' request'] : []), ...(f.respSchema === code ? [f.code + ' response'] : []),
  ...((f.rv && f.rv.by) || []).filter(b => b.schema === code).map(b => f.code + ' request (' + (f.rv.byField || 'field').replace(/^\$\.request\.(body\.)?/, '') + ' = ' + b.value + ')'),
  ...f.steps.filter(st => st.respSchema === code).map(st => f.code + ' step ' + st.name)]),
  ...cfg.schemas.filter(x => x.code !== code && refsTo(x.text, code)).map(x => 'schema ' + x.code)];

// ---------- generated SQL (Rows tab) ----------
function flowSql(f, lookupsUsed) {
  const q = v => "'" + String(v).replace(/'/g, "''") + "'"; const out = [];
  const opt = (c, v, num, cols, vals) => { if (v !== '' && v != null) { cols.push(c); vals.push(num ? v : q(v)); } };
  const fc = ['code', 'name', 'http_method', 'path_pattern'], fv = [q(f.code), q(f.name || f.code), q(f.method), q(f.path)];
  opt('request_schema_code', f.reqSchema, 0, fc, fv); opt('response_schema_code', f.respSchema, 0, fc, fv); opt('request_handler', f.reqHandler, 0, fc, fv); opt('response_handler', f.respHandler, 0, fc, fv); opt('error_handler', f.errorHandler, 0, fc, fv);
  if (String(f.successStatus) !== '200') opt('success_status', f.successStatus, 1, fc, fv); opt('timeout_ms', f.timeout, 1, fc, fv); if (f.audit !== 'INHERIT') opt('audit_mode', f.audit, 0, fc, fv); if (f.validation && f.validation !== 'BOTH') opt('schema_validation', f.validation, 0, fc, fv); if (!f.enabled) opt('enabled', 'false', 1, fc, fv); opt('application_code', f.application, 0, fc, fv); opt('service_code', f.serviceCode, 0, fc, fv);
  { const rv = rvOut(f.rv); if (rv) opt('request_validation', typeof rv === 'string' ? rv : JSON.stringify(rv), 0, fc, fv); }
  out.push('-- ' + (f.name || f.code) + '\nINSERT INTO gw_flow (' + fc.join(', ') + ')\nVALUES (' + fv.join(', ') + ');');
  const steps = [...f.steps].sort((a, b) => a.order - b.order);
  steps.forEach(st => {
    const c = isSql(st) ? ['flow_id', 'name', 'step_order', 'target_system', 'sql_text'] : isLocal(st) ? ['flow_id', 'name', 'step_order', 'target_system'] : ['flow_id', 'name', 'step_order', 'target_system', 'http_method', 'path_template'];
    const v = isSql(st) ? ['id', q(st.name), st.order, q(st.target), q(st.sql)] : isLocal(st) ? ['id', q(st.name), st.order, q(st.target)] : ['id', q(st.name), st.order, q(st.target), q(st.method), q(st.path)];
    opt('condition_expr', st.condition, 0, c, v); opt('success_expr', st.success, 0, c, v); if (st.onFailure !== 'STOP') opt('on_failure', st.onFailure, 0, c, v); opt('timeout_ms', st.timeout, 1, c, v);
    opt('response_schema_code', st.respSchema, 0, c, v); if (st.respValidation && st.respValidation !== 'INHERIT' && !isCondition(st)) opt('response_validation', st.respValidation, 0, c, v); opt('request_handler', st.reqHandler, 0, c, v); opt('response_handler', st.respHandler, 0, c, v); if (!isSql(st) && !isLocal(st)) opt('body_codec', st.bodyCodec, 0, c, v); if (!isSql(st) && !isCondition(st)) opt('body_template', st.bodyTemplate, 0, c, v); if (isCondition(st) && st.cases.length) opt('cases', JSON.stringify(st.cases.map(x => ({ when: x.when, then: x.then, ...(x.label ? { label: x.label } : {}), ...(x.builder ? { builder: x.builder } : {}) }))), 0, c, v); opt('next_on_success', st.nextOk, 0, c, v); opt('next_on_failure', st.nextFail, 0, c, v); if (!st.enabled) opt('enabled', 'false', 1, c, v);
    out.push('INSERT INTO gw_flow_step (' + c.join(', ') + ')\nSELECT ' + v.join(', ') + '\nFROM gw_flow WHERE code = ' + q(f.code) + ';');
  });
  const ruleSql = (r, i, st, resp) => {
    const c = st ? ['flow_id', 'step_id', 'phase', 'seq', 'target_type', 'target_path'] : ['flow_id', 'phase', 'seq', 'target_type', 'target_path'];
    const v = st ? ['f.id', 's.id', "'STEP_REQUEST'", i + 1, q(r.type), q(r.target)] : ['id', "'FLOW_RESPONSE'", i + 1, q(r.type), q(r.target)];
    if (resp) { c.push('response_name'); v.push(q(resp)); }
    if (r.em) { opt('error_map_code', r.em, 0, c, v); opt('error_map_where', JSON.stringify((r.emWhere || []).map(emCond).map(w => ({ field: w.field, ...(w.source ? { source: w.source } : { value: w.value }), ...(w.match ? { match: w.match } : {}) }))), 0, c, v); opt('error_map_output', r.emOut, 0, c, v); if (r.emFill) opt('error_map_fill', 'true', 1, c, v); if (int(r.emIndex) > 0) opt('error_map_index', int(r.emIndex), 1, c, v); }
    else { opt('source_path', r.source, 0, c, v); if (!r.source) opt('constant_value', r.constant, 0, c, v); }
    opt('default_value', r.def, 0, c, v); opt('lookup_code', r.lookup, 0, c, v); opt('converter', r.conv, 0, c, v); opt('field_handler', r.fh, 0, c, v); if (r.required) opt('required', 'true', 1, c, v);
    return 'INSERT INTO gw_mapping_rule (' + c.join(', ') + ')\nSELECT ' + v.join(', ') + (st ? '\nFROM gw_flow f JOIN gw_flow_step s ON s.flow_id = f.id\nWHERE f.code = ' + q(f.code) + ' AND s.name = ' + q(st.name) + ';' : '\nFROM gw_flow WHERE code = ' + q(f.code) + ';');
  };
  steps.forEach(st => { if (st.rules.length) out.push('-- ' + st.name + ': what the call sends\n' + st.rules.map((r, i) => ruleSql(r, i, st)).join('\n')); });
  if (f.response.length) out.push('-- what the client gets\n' + f.response.map((r, i) => ruleSql(r, i, null)).join('\n'));
  (f.responses || []).forEach(r => out.push('-- response ' + r.name + (isInfoResp(r) ? ': builds additionalInfo of SNAP responses (status_code unused)' : ' (HTTP ' + (r.status || 200) + '), answered by a branch') + '\nINSERT INTO gw_flow_response (flow_id, name, status_code' + (r.description ? ', description' : '') + ')\nSELECT id, ' + q(r.name) + ', ' + (parseInt(r.status, 10) || 200) + (r.description ? ', ' + q(r.description) : '') + '\nFROM gw_flow WHERE code = ' + q(f.code) + ';' + (r.rules.length ? '\n' + r.rules.map((x, i) => ruleSql(x, i, null, r.name)).join('\n') : '')));
  if (lookupsUsed.length) out.push('-- lookups the rules use (skip the ones the target database already has)\n' + lookupsUsed.map(([code, rows]) => rows.map(r => 'INSERT INTO gw_lookup_entry (lookup_code, source_value, target_value) VALUES (' + q(code) + ', ' + q(r.src) + ', ' + q(r.tgt) + ');').join('\n')).join('\n'));
  return out.join('\n\n');
}

// ---------- small view helpers ----------
const chipView = ch => html`
  <div style="display:flex;align-items:center;gap:6px;padding:4px 4px 4px 8px;border-radius:5px;background:#F4F3EF;font:11px ${MONO}">
    <span style=${`width:6px;height:6px;border-radius:50%;background:${ch.color};flex:none`}></span>
    <span class="hscroll" style="flex:1;min-width:0" title=${ch.label}>${ch.label}</span>
    <button class="x ro-hide" onClick=${ch.onRemove} style="border:0;background:none;color:#9A9CA2;cursor:pointer;padding:0 3px;font-size:13px;line-height:1">×</button>
  </div>`;
const zoneOverlay = (z, color, label) => html`
  ${z.active && html`<div style=${`position:absolute;inset:-5px;border:1.5px dashed ${color};border-radius:12px;background:color-mix(in oklch, ${color} 5%, transparent);pointer-events:none`}></div>`}
  ${z.over && html`<div style=${`position:absolute;inset:-5px;border-radius:12px;background:color-mix(in oklch, ${color} 12%, transparent);pointer-events:none;display:grid;place-items:end center;padding-bottom:6px;font:600 11px ${MONO};color:${color}`}>${label || ''}</div>`}`;
const zoneProps = z => ({ onDragOver: z.onDragOver, onDragLeave: z.onDragLeave, onDrop: z.onDrop });
const connector = html`<div style="width:26px;height:1px;background:#ADA99E;margin-top:38px;flex:none"></div>`;
// per-browser conveniences (a remembered layout); storage can be blocked, so never rely on it
const readPref = k => { try { return localStorage.getItem('gw-studio.' + k); } catch (e) { return null; } };
const writePref = (k, v) => { try { localStorage.setItem('gw-studio.' + k, v); } catch (e) { /* blocked: not remembered */ } };
const toggle = (on, onClick, w = 38, h = 22, cls = '', title = '') => html`
  <button class=${'tgl ' + cls} onClick=${onClick} title=${title || (on ? 'enabled' : 'disabled')} style=${`width:${w}px;height:${h}px;flex:none;border:0;border-radius:${h / 2}px;background:${on ? 'oklch(0.62 0.13 155)' : '#D3D0C7'};position:relative;cursor:pointer;padding:0`}>
    <span style=${`position:absolute;top:3px;left:${on ? w - h + 3 : 3}px;width:${h - 6}px;height:${h - 6}px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.2)`}></span>
  </button>`;
// ---------- branching: where the flow goes after a step ----------
const OK_C = 'oklch(0.5 0.13 155)', FAIL_C = 'oklch(0.55 0.18 25)';
/** Renames a step and the routes of other steps that point at it. */
const renameStep = (fl, st, v) => { const old = st.name; st.name = v; fl.steps.forEach(x => { if (x.nextOk === old) x.nextOk = v; if (x.nextFail === old) x.nextFail = v; (x.cases || []).forEach(c => { if (c.then === old) c.then = v; }); }); };
/** A route as shown to people: RESPOND:x → "respond x". */
const routeLabel = v => (v && v.startsWith('RESPOND:') ? '⇒ ' + v.slice(8) : v);
// ---------- condition builder: rows (field, operator, value) joined by && or || → a WHEN expression ----------
const COND_OPS = [['==', 'equals'], ['!=', 'not equal'], ['>', 'greater than'], ['>=', 'at least'], ['<', 'less than'], ['<=', 'at most'], ['empty', 'is empty'], ['notEmpty', 'is not empty'], ['matches', 'matches regex']];
/** A value as an expression literal: numbers, true/false/null and ${…} as they are, anything else quoted. */
const condLiteral = v => { const t = String(v == null ? '' : v).trim(); return /^-?\d+(\.\d+)?$/.test(t) || /^(true|false|null)$/.test(t) || /^\$\{[^}]+\}$/.test(t) ? t : "'" + t.replace(/'/g, "''") + "'"; };
/** The WHEN expression of builder rows; '' when no row has a field. */
const condExpr = b => {
  const parts = ((b && b.rows) || []).filter(r => (r.field || '').trim()).map(r => {
    const f = '${' + r.field.trim().replace(/^\$\.?/, '') + '}';
    if (r.op === 'empty') return '(' + f + ' == null || ' + f + " == '')";
    if (r.op === 'notEmpty') return '(' + f + ' != null && ' + f + " != '')";
    if (r.op === 'matches') return f + " matches '" + String(r.value || '').replace(/'/g, "''") + "'";
    return f + ' ' + (r.op || '==') + ' ' + condLiteral(r.value);
  });
  return parts.join(b && b.join === '||' ? ' || ' : ' && ');
};
/** Every leaf path of a sample context under request and the given steps, for the field suggestions; fields of array items as [*]. */
const leafPaths = (ctx, stepNames) => {
  const out = []; const walk = (v, p, d) => { if (d > 6) return; if (v !== null && typeof v === 'object' && !Array.isArray(v)) { Object.keys(v).forEach(k => walk(v[k], p + '.' + k, d + 1)); } else { out.push(p); if (Array.isArray(v) && v.length) walk(v[0], p + '[*]', d + 1); } };
  walk((ctx && ctx.request) || {}, 'request', 0); stepNames.forEach(n => walk(((ctx && ctx.steps) || {})[n], 'steps.' + n, 0));
  return out;
};
/** " → step" or " ⇒ response": a route after a label. */
const via = v => (v && v.startsWith('RESPOND:') ? ' ' + routeLabel(v) : ' → ' + (v || '?'));
/** The routes of a step for its card: ✓ target / ✗ target, else its on_failure. */
const routeTag = st => {
  if (!st.nextOk && !st.nextFail) return html`<span style=${`color:${st.onFailure === 'CONTINUE' ? C.out : '#9A9CA2'}`}>${st.onFailure}</span>`;
  return html`<span style="display:flex;gap:7px;white-space:nowrap">${st.nextOk && html`<span style=${`color:${OK_C}`}>✓ ${routeLabel(st.nextOk)}</span>`}${html`<span style=${`color:${FAIL_C}`}>✗ ${routeLabel(st.nextFail || st.onFailure)}</span>`}</span>`;
};
/**
 * Orthogonal route from {@code s} (leaving in direction {@code sd}) to {@code t} (entered against {@code td}) that never
 * crosses a rectangle of {@code rects}: A* over the grid of the rectangles' edges, each bend costing extra, edges already
 * used by other arrows costing more (so parallel arrows spread out). Returns the corner points, or null.
 */
const orthoRoute = (rects, s, sd, t, td, used, stub = 10) => {
  const M = 8;
  const s0 = { x: s.x + sd[0] * stub, y: s.y + sd[1] * stub }, t0 = { x: t.x + td[0] * 10, y: t.y + td[1] * 10 };
  const inside = (x, y, m) => rects.some(r => x > r.l - m && x < r.r + m && y > r.t - m && y < r.b + m);
  const hits = (a, b) => rects.some(r => {
    const m = M - 2;
    if (a.y === b.y) return a.y > r.t - m && a.y < r.b + m && Math.max(a.x, b.x) > r.l - m && Math.min(a.x, b.x) < r.r + m;
    return a.x > r.l - m && a.x < r.r + m && Math.max(a.y, b.y) > r.t - m && Math.min(a.y, b.y) < r.b + m;
  });
  const top = Math.min(...rects.map(r => r.t), s.y, t.y) - 26, bottom = Math.max(...rects.map(r => r.b), s.y, t.y) + 26;
  const xs = [...new Set([s0.x, t0.x, ...rects.flatMap(r => [r.l - M, r.r + M])].map(Math.round))].sort((a, b) => a - b);
  const ys = [...new Set([s0.y, t0.y, top, bottom, ...rects.flatMap(r => [r.t - M, r.b + M])].map(Math.round))].sort((a, b) => a - b);
  const W = xs.length, key = (i, j) => j * W + i;
  const si = xs.indexOf(Math.round(s0.x)), sj = ys.indexOf(Math.round(s0.y)), ti = xs.indexOf(Math.round(t0.x)), tj = ys.indexOf(Math.round(t0.y));
  // state: node + direction it was entered (0..3), so bends can be charged
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const dist = new Map(), prev = new Map(), open = [];
  const startDir = DIRS.findIndex(d => d[0] === sd[0] && d[1] === sd[1]);
  const sk = key(si, sj) * 4 + startDir; dist.set(sk, 0); open.push([Math.abs(xs[ti] - xs[si]) + Math.abs(ys[tj] - ys[sj]), 0, si, sj, startDir]);
  let goal = null;
  while (open.length) {
    let bi = 0; for (let n = 1; n < open.length; n++) if (open[n][0] < open[bi][0]) bi = n;
    const [, g, i, j, d] = open.splice(bi, 1)[0];
    const ck = key(i, j) * 4 + d; if (g > dist.get(ck)) continue;
    if (i === ti && j === tj) { goal = ck; break; }
    DIRS.forEach(([dx, dy], nd) => {
      const ni = i + dx, nj = j + dy; if (ni < 0 || nj < 0 || ni >= W || nj >= ys.length) return;
      const a = { x: xs[i], y: ys[j] }, b = { x: xs[ni], y: ys[nj] };
      if (!(ni === ti && nj === tj) && inside(b.x, b.y, M - 1)) return;
      if (hits(a, b)) return;
      const ek = Math.min(key(i, j), key(ni, nj)) + ':' + Math.max(key(i, j), key(ni, nj));
      const ng = g + Math.abs(b.x - a.x) + Math.abs(b.y - a.y) + (nd !== d ? 30 : 0) + (used.has(ek) ? 40 : 0);
      const nk = key(ni, nj) * 4 + nd;
      if (!dist.has(nk) || ng < dist.get(nk)) { dist.set(nk, ng); prev.set(nk, ck); open.push([ng + Math.abs(xs[ti] - b.x) + Math.abs(ys[tj] - b.y), ng, ni, nj, nd]); }
    });
  }
  if (goal === null) return null;
  const pts = []; let c = goal;
  while (c !== undefined) { const n = Math.floor(c / 4); pts.unshift({ x: xs[n % W], y: ys[Math.floor(n / W)] }); const p = prev.get(c); if (p !== undefined) used.add(Math.min(n, Math.floor(p / 4)) + ':' + Math.max(n, Math.floor(p / 4))); c = p; }
  const all = [s, ...pts, t];
  return all.filter((p, n) => n === 0 || n === all.length - 1 || !((all[n - 1].x === p.x && p.x === all[n + 1].x) || (all[n - 1].y === p.y && p.y === all[n + 1].y)));
};
/** SVG path through corner points with rounded corners. */
const roundedPath = (pts, r = 7) => {
  let d = `M${pts[0].x},${pts[0].y}`;
  for (let n = 1; n < pts.length - 1; n++) {
    const a = pts[n - 1], p = pts[n], b = pts[n + 1];
    const la = Math.hypot(p.x - a.x, p.y - a.y), lb = Math.hypot(b.x - p.x, b.y - p.y), k = Math.min(r, la / 2, lb / 2);
    d += ` L${p.x - (p.x - a.x) / la * k},${p.y - (p.y - a.y) / la * k} Q${p.x},${p.y} ${p.x + (b.x - p.x) / lb * k},${p.y + (b.y - p.y) / lb * k}`;
  }
  const z = pts[pts.length - 1]; return d + ` L${z.x},${z.y}`;
};
/** Draws the jumps of a flow as elbow arrows around the cards: success leaves a card's top, failure its bottom. */
const drawRoutes = (svg, f) => {
  const box = svg.parentElement; if (!box) return;
  const b = box.getBoundingClientRect();
  const rel = el => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left - b.left), r: Math.round(r.right - b.left), t: Math.round(r.top - b.top), b: Math.round(r.bottom - b.top), el }; };
  const rects = [...box.querySelectorAll('[data-step],[data-node],[data-resp],[data-ob]')].map(rel);
  const card = name => box.querySelector(name === 'END' ? '[data-node="out"]' : name.startsWith('RESPOND:') ? `[data-resp="${CSS.escape(name.slice(8))}"]` : `[data-step="${CSS.escape(name)}"]`);
  const used = new Set(); const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let out = '';
  const arrow = (from, to, ok, label, k, isCase) => {
    const S = rel(from), T = rel(to);
    // leave by the top (success) or bottom (failure), else by a side when a card sits right against that edge
    const sources = [
      [{ x: Math.round(ok ? S.r - 24 - k * 8 : S.l + 24 + k * 8), y: ok ? S.t : S.b }, [0, ok ? -1 : 1], 0],
      [{ x: S.r, y: Math.round(S.t + (ok ? 18 : S.b - S.t - 18) + k * 10) }, [1, 0], 0],
      [{ x: S.l, y: Math.round(S.t + (ok ? 18 : S.b - S.t - 18) + k * 10) }, [-1, 0], 90]];
    // enter the target from its left, top or bottom
    const targets = [
      [{ x: T.l, y: Math.round(T.t + 18 + k * 12) }, [-1, 0]],
      [{ x: Math.round(T.l + 26 + k * 8), y: T.t }, [0, -1]],
      [{ x: Math.round(T.l + 26 + k * 8), y: T.b }, [0, 1]]];
    let best = null;
    sources.forEach(([s, sd, extra]) => targets.forEach(([t, td]) => {
      // every card is an obstacle, source and target included: the stubs at the ports start outside their margins;
      // each arrow's stub has its own length, so arrows leaving through the same gap take separate lanes
      const trial = new Set(used); const pts = orthoRoute(rects, s, sd, t, td, trial, 10 + k * 5);
      if (!pts) return;
      const len = pts.reduce((a, p, n) => a + (n ? Math.abs(p.x - pts[n - 1].x) + Math.abs(p.y - pts[n - 1].y) : 0), 0) + pts.length * 30 + extra;
      if (!best || len < best.len) best = { pts, len, trial };
    }));
    if (!best) return;
    best.trial.forEach(e => used.add(e));
    const c = isCase ? C.cond : ok ? OK_C : FAIL_C; const pts = best.pts;
    out += `<path d="${roundedPath(pts)}" fill="none" stroke="${c}" stroke-width="1.6" stroke-dasharray="${ok ? '' : '5 3'}" stroke-linejoin="round" marker-end="url(#arr-${isCase ? 'case' : ok ? 'ok' : 'fail'})"/>`;
    drawn.push({ pts, c, ok, text: (isCase ? '◆' : ok ? '✓' : '✗') + ' ' + label });
  };
  /**
   * Labels go last, where they cover no card, no line and no other label: along a horizontal leg (longest first, above
   * or below it), else beside a vertical leg or next to where the arrow leaves its card. When nothing is free the label
   * is left out (the step card shows its routes too).
   */
  const placeLabels = () => {
    const taken = drawn.flatMap(d => d.pts.slice(1).map((z, n) => { const a = d.pts[n];
      return { l: Math.min(a.x, z.x) - 2, r: Math.max(a.x, z.x) + 2, t: Math.min(a.y, z.y) - 2, b: Math.max(a.y, z.y) + 2 }; }));
    drawn.forEach(({ pts, c, ok, text }) => {
      const w = text.length * 6.4 + 6, h = 13;
      const box = (x, y) => ({ l: x - w / 2, r: x + w / 2, t: y - h + 3, b: y + 3 });
      const free = (x, y) => { const r = box(x, y); return ![...rects, ...taken].some(o => r.l < o.r && r.r > o.l && r.t < o.b && r.b > o.t); };
      const legs = pts.slice(1).map((z, n) => [pts[n], z]).filter(([a, z]) => Math.abs(z.x - a.x) + Math.abs(z.y - a.y) > 20);
      const spots = [];
      legs.filter(([a, z]) => a.y === z.y).sort((p1, p2) => Math.abs(p2[1].x - p2[0].x) - Math.abs(p1[1].x - p1[0].x)).forEach(([a, z]) => {
        const mid = (a.x + z.x) / 2, half = Math.max(0, (Math.abs(z.x - a.x) - w) / 2);
        [0, -half, half].forEach(dx => [a.y - 5, a.y + 13].forEach(y => spots.push([mid + dx, y])));
      });
      legs.filter(([a, z]) => a.x === z.x).forEach(([a, z]) => [a.x + w / 2 + 5, a.x - w / 2 - 5].forEach(x => spots.push([x, (a.y + z.y) / 2 + 4])));
      [[0, ok ? -6 : 14], [0, ok ? -20 : 28], [w / 2 + 6, 4], [-w / 2 - 6, 4]].forEach(([dx, dy]) => spots.push([pts[1].x + dx, pts[1].y + dy]));
      const spot = spots.find(([x, y]) => free(x, y));
      if (!spot) return;
      taken.push(box(spot[0], spot[1]));
      out += `<text x="${spot[0]}" y="${spot[1]}" text-anchor="middle" font-size="10.5" font-family="${MONO.replace(/"/g, '')}" fill="${c}" paint-order="stroke" stroke="#F4F3EF" stroke-width="3">${esc(text)}</text>`;
    });
  };
  const drawn = [];
  let k = 0;
  f.steps.forEach(st => {
    const from = box.querySelector(`[data-step="${CSS.escape(st.name)}"]`); if (!from) return;
    [[st.nextOk, true], [st.nextFail, false]].forEach(([to, ok]) => {
      if (!to || to === 'FAIL') return; const el = card(to); if (!el) return;
      arrow(from, el, ok, to === 'END' ? 'END' : (isCondition(st) ? 'otherwise' : st.name) + via(to), k++ % 3);
    });
    (isCondition(st) ? st.cases : []).forEach((c, n) => {
      if (!c.then || c.then === 'FAIL') return; const el = card(c.then); if (!el) return;
      arrow(from, el, true, (c.label || 'case ' + (n + 1)) + via(c.then), k++ % 3, true);
    });
  });
  placeLabels();
  svg.setAttribute('width', box.scrollWidth); svg.setAttribute('height', box.scrollHeight);
  svg.innerHTML = `<defs><marker id="arr-ok" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${OK_C}"/></marker><marker id="arr-fail" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${FAIL_C}"/></marker><marker id="arr-case" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L8,4 L0,8 z" fill="${C.cond}"/></marker></defs>` + out;
};
const errList = errs => errs.length > 0 && html`<div style="display:flex;flex-direction:column;gap:3px">${errs.map(e => html`<div style=${`font:11px/1.45 ${MONO};color:oklch(0.5 0.18 25)`}>${e}</div>`)}</div>`;
const pageHead = (title, desc, btnLabel, onBtn) => html`
  <div style="display:flex;align-items:flex-end;gap:16px">
    <div style="flex:1">
      <div style="font-size:22px;font-weight:600;letter-spacing:-0.02em">${title}</div>
      <div style="margin-top:4px;font-size:12.5px;color:#6A6D75;line-height:1.45">${desc}</div>
    </div>
    ${btnLabel && html`<button class="btn-dark ro-hide" onClick=${onBtn} style="border:0;background:#17181C;color:#fff;border-radius:7px;padding:9px 14px;cursor:pointer;font-weight:500">${btnLabel}</button>`}
  </div>`;
const inputStyle = (h = 32, size = 12) => `height:${h}px;border:1px solid #E4E1D8;border-radius:6px;padding:0 9px;font:${size}px ${MONO};background:#FAF9F6;width:100%;min-width:0`;
const label10 = t => html`<span style=${`font:10px ${MONO};letter-spacing:.06em;color:#9A9CA2`}>${t}</span>`;
const mono = t => html`<span style=${`font-family:${MONO}`}>${t}</span>`;

// ---------- assistant: safe Markdown ----------
const esc = t => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function inlineMd(t) {
  // t is already escaped; code spans are cut out first so nothing inside them is formatted
  const codes = [];
  t = t.replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
    if (/^studio:/.test(url)) return '<a href="#" data-nav="' + url + '">' + label + '</a>';
    if (/^https?:\/\//.test(url)) return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>';
    return label;
  });
  t = t.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|[\s(])\*([^*\s][^*]*)\*(?=$|[\s).,:;!?])/g, '$1<i>$2</i>')
    .replace(/(^|[\s(])_([^_\s][^_]*)_(?=$|[\s).,:;!?])/g, '$1<i>$2</i>');
  return t.replace(/\u0000(\d+)\u0000/g, (m, i) => '<code>' + codes[+i] + '</code>');
}
function md(src) {
  const lines = esc(src).split('\n'); const out = []; let i = 0;
  const isTable = l => /^\s*\|.*\|\s*$/.test(l);
  while (i < lines.length) {
    const l = lines[i];
    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(l);
    if (fence) {
      const body = []; i++;
      while (i < lines.length && !new RegExp('^\\s*' + fence[1] + '\\s*$').test(lines[i])) body.push(lines[i++]);
      i++;
      out.push('<div class="md-code"><button class="md-copy" data-copy="1">Copy</button>' + (fence[2] ? '<span class="md-lang">' + fence[2] + '</span>' : '') + '<pre><code>' + body.join('\n') + '</code></pre></div>');
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(l);
    if (h) { out.push('<h4>' + inlineMd(h[2]) + '</h4>'); i++; continue; }
    if (isTable(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const row = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => inlineMd(c.trim()));
      let html = '<table><thead><tr>' + row(l).map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>'; i += 2;
      while (i < lines.length && isTable(lines[i])) { html += '<tr>' + row(lines[i]).map(c => '<td>' + c + '</td>').join('') + '</tr>'; i++; }
      out.push(html + '</tbody></table>'); continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l); const items = [];
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        let item = lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''); i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) item += ' ' + lines[i++].trim();
        items.push('<li>' + inlineMd(item) + '</li>');
      }
      out.push((ordered ? '<ol>' : '<ul>') + items.join('') + (ordered ? '</ol>' : '</ul>')); continue;
    }
    if (!l.trim()) { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|([-*]|\d+\.)\s+)/.test(lines[i]) && !isTable(lines[i])) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    out.push('<p>' + inlineMd(para.join('<br>')) + '</p>');
  }
  return out.join('');
}

class App extends Component {
  constructor() {
    super();
    this.state = { token: storage.get(TOKEN_KEY) || '', phase: storage.get(TOKEN_KEY) ? 'loading' : 'login', loginError: '', tokenInput: '',
      screen: 'flows', tab: 'pipeline', cur: 0, sel: { kind: 'flow' }, scope: 'resp', drag: null, over: null, toast: null, copied: false,
      cfg: null, baseJson: '', version: null, catalog: null, problems: [], samples: {}, preview: null, saving: false, confirm: null };
    this.timers = {};
    this.reqSeq = { validate: 0, preview: 0 };
  }

  // ---------- browser history: each screen has an address (#/flows, #/flow/CODE/mapping, ...) ----------
  /** The address of the current screen, or null while there is nothing to show. */
  routeOf(st) {
    if (st.phase !== 'ready' || !st.cfg) return null;
    if (st.screen === 'flow') { const f = st.cfg.flows[st.cur]; return f ? '#/flow/' + encodeURIComponent(f.code) + '/' + st.tab : '#/flows'; }
    return '#/' + st.screen;
  }

  /** Navigation part of the state an address stands for; null when it names nothing (e.g. a deleted flow). */
  stateOfRoute(hash) {
    const m = /^#\/([a-z]+)(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(hash || '');
    if (!m) return null;
    if (m[1] === 'flow') {
      const i = this.state.cfg.flows.findIndex(f => f.code === decodeURIComponent(m[2] || ''));
      if (i < 0) return null;
      return { screen: 'flow', cur: i, tab: ['pipeline', 'mapping', 'schemas', 'tests', 'rows'].includes(m[3]) ? m[3] : 'pipeline', sel: { kind: 'flow' }, scope: 'resp', preview: null };
    }
    return ['flows', 'targets', 'lookups', 'schemas', 'errormaps', 'storages', 'audit'].includes(m[1]) ? { screen: m[1] } : null;
  }

  /** Records a screen change in the browser history (a new entry, or the same one when only the flow code changed). */
  componentDidUpdate(prevProps, prev) {
    const route = this.routeOf(this.state);
    if (!route || route === location.hash) return;
    const st = this.state;
    const sameScreen = prev.phase === 'ready' && prev.screen === st.screen && prev.cur === st.cur && prev.tab === st.tab;
    if (this.restoring || sameScreen || !location.hash) {
      history.replaceState({ i: this.histIndex || 0 }, '', route);
    } else {
      this.histIndex = (this.histIndex || 0) + 1;
      history.pushState({ i: this.histIndex }, '', route);
    }
  }

  /** Back: the previous Studio screen when there is one, else the list of flows. */
  goBack() {
    if ((this.histIndex || 0) > 0) history.back();
    else this.setState({ screen: 'flows', preview: null });
  }

  componentDidMount() {
    if (this.state.token) this.load();
    window.addEventListener('popstate', e => {
      if (this.state.phase !== 'ready') return;
      this.histIndex = e.state && typeof e.state.i === 'number' ? e.state.i : 0;
      const next = this.stateOfRoute(location.hash) || { screen: 'flows' };
      this.restoring = true;
      this.setState({ ...next, appModal: null, specModal: null, confirm: null }, () => { this.restoring = false; this.changed(); });
    });
    document.addEventListener('keydown', e => {
      if (this.state.confirm) { // modal: Esc cancels, Enter confirms, Tab stays between its two buttons
        if (e.key === 'Escape') { e.preventDefault(); this.setState({ confirm: null }); }
        else if (e.key === 'Enter') { e.preventDefault(); if (document.activeElement && document.activeElement.id === 'confirm-cancel') this.setState({ confirm: null }); else this.confirmed(); }
        else if (e.key === 'Tab') { e.preventDefault(); const next = document.activeElement && document.activeElement.id === 'confirm-ok' ? 'confirm-cancel' : 'confirm-ok'; const el = document.getElementById(next); if (el) el.focus(); }
        return;
      }
      const t = e.target; const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey) {
        const el = document.getElementById('palette-search') || document.getElementById('target-search') || document.getElementById('list-search');
        if (el) { e.preventDefault(); el.focus(); el.select(); }
      }
    });
    // a vertical mouse wheel over a field whose text overflows scrolls it sideways (scrollbars are hidden);
    // at either end the page scrolls as usual
    document.addEventListener('wheel', e => {
      if (e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const el = e.target.closest && e.target.closest('.hscroll, input:not([type=checkbox]):not([type=password])');
      if (!el || el.scrollWidth <= el.clientWidth + 1) return;
      const before = el.scrollLeft;
      el.scrollLeft += e.deltaY;
      if (el.scrollLeft !== before) e.preventDefault();
    }, { passive: false });
    window.addEventListener('beforeunload', e => { if (this.dirty()) { e.preventDefault(); e.returnValue = ''; } });
  }

  // ---------- server ----------
  async api(method, path, body) {
    const r = await fetch('api/' + path, { method, headers: { 'Content-Type': 'application/json', 'X-Admin-Token': this.state.token }, body: body === undefined ? undefined : JSON.stringify(body) });
    let json = {};
    try { json = await r.json(); } catch (e) { /* empty body */ }
    if (r.status === 401) { storage.set(TOKEN_KEY, null); this.setState({ phase: 'login', loginError: 'The admin token was rejected.' }); throw new Error('unauthorized'); }
    return { status: r.status, json };
  }

  async load() {
    this.setState({ phase: 'loading' });
    try {
      const [c, cat] = await Promise.all([this.api('GET', 'config'), this.api('GET', 'catalog')]);
      if (c.status !== 200) throw new Error((c.json.errors || ['HTTP ' + c.status]).join('; '));
      const cfg = fromApi(c.json);
      this.setState({ phase: 'ready', cfg, baseJson: JSON.stringify(toApi(cfg)), version: c.json.version, catalog: cat.json, problems: [], preview: null,
        cur: Math.min(this.state.cur, Math.max(cfg.flows.length - 1, 0)) }, () => {
        const target = !this.routed && this.stateOfRoute(location.hash);
        this.routed = true;
        if (target) { this.restoring = true; this.setState(target, () => { this.restoring = false; this.changed(); }); } else this.changed();
      });
    } catch (e) {
      if (e.message !== 'unauthorized') this.setState({ phase: 'error', loginError: String(e.message || e) });
    }
  }

  dirty() { return this.state.cfg && JSON.stringify(toApi(this.state.cfg)) !== this.state.baseJson; }

  changed() {
    clearTimeout(this.timers.v); this.timers.v = setTimeout(() => this.validate(), 350);
    clearTimeout(this.timers.p); this.timers.p = setTimeout(() => this.runPreview(), 300);
  }

  async validate() {
    const n = ++this.reqSeq.validate;
    try {
      const r = await this.api('POST', 'validate', toApi(this.state.cfg));
      if (n === this.reqSeq.validate && r.status === 200) this.setState({ problems: r.json.errors || [] });
    } catch (e) { /* shown by api() */ }
  }

  async runPreview() {
    const s = this.state; const f = s.cfg && s.cfg.flows[s.cur];
    if (!f || s.screen !== 'flow' || s.tab !== 'mapping') return;
    const st = s.scope !== 'resp' ? f.steps.find(x => x.id === s.scope) || null : null;
    const rs = s.scope.startsWith('resp:') ? (f.responses || []).find(x => 'resp:' + x.id === s.scope) : null;
    let sample;
    try { sample = this.sampleText(f) ? JSON.parse(this.sampleText(f)) : synthSample(f, s.cfg.lookups); } catch (e) { this.setState({ preview: { errors: ['sample context is not valid JSON: ' + e.message], rules: [], output: null } }); return; }
    const n = ++this.reqSeq.preview;
    try {
      const r = await this.api('POST', 'preview', { config: toApi(s.cfg), flow: f.code, step: st ? st.name : null, response: rs ? rs.name : null, sample });
      if (n === this.reqSeq.preview) this.setState({ preview: r.status === 200 ? { ...r.json, key: f.code + '/' + (st ? st.name : rs ? '@' + rs.name : '') } : { errors: r.json.errors || ['HTTP ' + r.status], rules: [], output: null } });
    } catch (e) { /* shown by api() */ }
  }

  sampleText(f) { return this.state.samples[f.code]; }

  async save() {
    const s = this.state;
    this.setState({ saving: true });
    try {
      const r = await this.api('PUT', 'config', { baseVersion: s.version, config: toApi(s.cfg) });
      const ok = r.status === 200;
      const notes = { 200: 'Saved and swapped in atomically. In-flight requests finish on the previous snapshot.', 409: 'Nothing was saved. Someone changed the configuration after you loaded it: copy what you need, then Discard to load the latest.', 422: r.json.saved ? 'Saved, but the reload was rejected. The previous configuration keeps serving traffic.' : 'Rejected, nothing was saved. The current configuration keeps serving traffic.', 503: 'Nothing was saved.' };
      this.setState({ saving: false, toast: { status: String(r.status), color: ok ? 'oklch(0.78 0.13 155)' : 'oklch(0.72 0.15 25)', body: pretty(r.json), note: notes[r.status] || '' } });
      if (ok) this.setState(st => ({ baseJson: JSON.stringify(toApi(st.cfg)), version: r.json.version }));
      if (r.status === 422) this.setState({ problems: r.json.errors || [] });
    } catch (e) { this.setState({ saving: false }); }
  }

  /**
   * Every delete goes through here: a modal names what goes and runs go() only on confirm. Deletes change the
   * draft only; nothing reaches the database until Save & reload. View-only: nothing to delete.
   */
  ask(title, body, go, ok = 'Delete') {
    if (this.ro) return;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    this.setState({ confirm: { title, body, go, ok } }, () => { const el = document.getElementById('confirm-ok'); if (el) el.focus(); });
  }
  confirmed() { const c = this.state.confirm; this.setState({ confirm: null }); if (c) c.go(); }

  discard() {
    this.ask('Discard unsaved changes?', 'Every change since the last load or save is thrown away and the stored configuration is loaded again.', () => { this.setState({ samples: {} }); this.load(); }, 'Discard changes');
  }

  // ---------- state ops ----------
  /** gateway.studio.mode=view-only: nothing can change (the server refuses saves and test runs too). */
  get ro() { return !!(this.state.catalog && this.state.catalog.studioMode === 'view-only'); }
  // view-only: re-render so a field the user typed into shows the real (unchanged) value again
  mut(fn) { if (this.ro) { this.forceUpdate(); return; } this.setState(s => { const cfg = clone(s.cfg); const extra = fn(cfg.flows[s.cur], s, cfg) || {}; return { cfg, ...extra }; }, () => this.changed()); }
  mutCfg(fn) { if (this.ro) { this.forceUpdate(); return; } this.setState(s => { const cfg = clone(s.cfg); fn(cfg, s); return { cfg }; }, () => this.changed()); }
  norm(f) {
    const os = [...new Set(f.steps.map(x => x.order))].sort((a, b) => a - b); f.steps.forEach(x => { x.order = os.indexOf(x.order) + 1; });
    // a route to a deleted step goes back to the default (the server would reject it)
    const names = new Set(f.steps.map(x => x.name)); const resps = new Set((f.responses || []).map(r => 'RESPOND:' + r.name));
    const keep = v => !v || v === 'END' || v === 'FAIL' || names.has(v) || resps.has(v);
    f.steps.forEach(x => { if (!keep(x.nextOk)) x.nextOk = ''; if (!keep(x.nextFail)) x.nextFail = ''; (x.cases || []).forEach(c => { if (!keep(c.then)) c.then = ''; }); });
    if (/^RESPOND:/.test(f.errorHandler || '') && !resps.has(f.errorHandler)) f.errorHandler = '';
  }
  ds(payload) { if (this.ro) return e => e.preventDefault(); return e => { e.dataTransfer.effectAllowed = 'copyMove'; try { e.dataTransfer.setData('text/plain', payload.kind); } catch (_) { /* ignore */ } setTimeout(() => this.setState({ drag: payload, over: null }), 0); }; }
  dragEnd = () => this.setState({ drag: null, over: null });
  zone(id, accepts, onDrop) {
    const d = this.state.drag; const active = !!d && accepts(d); const over = active && this.state.over === id;
    return {
      active, over, bg: over ? 'oklch(0.62 0.17 42 / 0.14)' : 'oklch(0.62 0.17 42 / 0.05)',
      onDragOver: e => { const dd = this.state.drag; if (dd && accepts(dd)) { e.preventDefault(); e.stopPropagation(); if (this.state.over !== id) this.setState({ over: id }); } },
      onDragLeave: e => { if (this.state.over === id && !e.currentTarget.contains(e.relatedTarget)) this.setState({ over: null }); },
      onDrop: e => { const dd = this.state.drag; if (!dd || !accepts(dd)) return; e.preventDefault(); e.stopPropagation(); this.setState({ drag: null, over: null }); onDrop(dd); }
    };
  }
  /** The codec that decodes a step's responses: its own, its target's, or the default for its body template. */
  stepCodec(st) {
    if (st.bodyCodec) return st.bodyCodec;
    const t = this.state.cfg.targets.find(x => x.code === st.target) || (this.state.catalog.configTargets || []).find(x => x.code === st.target);
    if (t && t.bodyCodec) return t.bodyCodec;
    return st.bodyTemplate && templateKind(st.bodyTemplate) === 'xml' ? (/:?Envelope/.test(st.bodyTemplate) ? 'soapCodec' : 'xmlCodec') : '';
  }

  /** Stores {@code text} (JSON, or XML / SOAP decoded by the step's codec) as the step's response example. */
  async applyExample(f, st, text) {
    const t = String(text || '').trim(); const ex = this.state.exEdit;
    const fail = m => this.setState({ exEdit: { ...ex, text, busy: false, error: m } });
    if (!t) { fail('Paste a response first.'); return; }
    let body;
    if (t.startsWith('<')) {
      this.setState({ exEdit: { ...ex, text, busy: true, error: '' } });
      const r = await this.api('POST', 'decode', { codec: this.stepCodec(st) || null, text: t });
      if (r.status !== 200) { fail((r.json.errors || ['HTTP ' + r.status]).join('; ')); return; }
      body = r.json.body;
    } else {
      try { body = JSON.parse(t); } catch (e) { fail('Not valid JSON: ' + e.message); return; }
    }
    const json = pretty(body);
    this.mut(fl => { fl.steps.find(x => x.id === st.id).example = json; return { exEdit: null }; });
    // an edited sample context wins over the generated one: put the example in it too
    const stored = this.sampleText(f);
    if (stored) { try { const smp = JSON.parse(stored); smp.steps = smp.steps || {}; smp.steps[st.name] = { ...(smp.steps[st.name] || { outcome: 'SUCCESS', status: 200, headers: {} }), body }; this.setState(x => ({ samples: { ...x.samples, [f.code]: pretty(smp) } })); } catch (e) { /* invalid sample: left as it is */ } }
  }

  /** Fills the example editor with the newest audited response of the step. */
  async lastResponse(f, st) {
    const ex = this.state.exEdit; this.setState({ exEdit: { ...ex, busy: true, error: '' } });
    const r = await this.api('GET', 'audit/last-response?flow=' + encodeURIComponent(f.code) + '&step=' + encodeURIComponent(st.name));
    if (r.status !== 200) { this.setState({ exEdit: { ...ex, busy: false, error: (r.json.errors || ['HTTP ' + r.status]).join('; ') } }); return; }
    let v = r.json.response_payload; try { v = JSON.parse(v); } catch (e) { /* stored as text */ }
    const text = typeof v === 'string' ? (v.trim().startsWith('<') ? prettyXml(v) : v) : pretty(v);
    this.setState({ exEdit: { ...ex, busy: false, error: '', text, note: 'From call ' + r.json.correlation_id + ' at ' + r.json.started_at + '. Masked fields stay masked.' } });
  }

  allTargets() {
    const s = this.state; const db = s.cfg.targets.map(t => ({ code: t.code, base: t.base, headers: t.headers, source: 'db' }));
    const yml = (s.catalog.configTargets || []).filter(t => !db.some(d => d.code === t.code)).map(t => ({ code: t.code, base: t.baseUrl || '', headers: (t.headers || []).map(n => ({ n, v: '<application.yml>' })), source: 'yml' }));
    return [...db, ...yml];
  }
  newStep(f, target, order, sql, store) {
    const base = sql ? 'query' : store ? 'store' : target === 'TRANSFORM' ? 'transform' : target === 'CONDITION' ? 'check' : String(target).toLowerCase().split('_')[0] || 'call';
    let name = base, i = 2; while (f.steps.some(x => x.name === name)) name = base + (i++);
    return { id: uid('s'), name, order, target, method: 'GET', path: '/', onFailure: 'STOP', nextOk: '', nextFail: '', timeout: '', condition: '', success: '', reqHandler: '', respHandler: '', respSchema: '', bodyCodec: '', enabled: true, rules: [],
      sql: sql ? 'SELECT *\nFROM my_table\nWHERE id = :id' : null,
      cases: target === 'CONDITION' ? [{ id: uid('c'), when: '${request.body.amount} <= 0', then: '', label: 'not positive', builder: { join: '&&', rows: [{ field: 'request.body.amount', op: '<=', value: '0' }] } }] : [],
      ...(store ? { method: 'PUT', path: '/{yyyy}/{MM}/{uuid}-{filename}', rules: [ruleIn({ type: 'BODY', target: '$.file', source: '$.request.files.file', required: true })] } : {}) };
  }
  place(d, order, insert) {
    this.mut(f => {
      if (insert) f.steps.forEach(x => { if (x.order >= order) x.order++; });
      let id;
      if (d.kind === 'call') { const st = this.newStep(f, d.target, order, d.sql, d.store); f.steps.push(st); id = st.id; } else { const st = f.steps.find(x => x.id === d.id); if (st) st.order = order; id = d.id; }
      this.norm(f);
      return { sel: { kind: 'step', id } };
    });
  }

  /** Database storages (Studio > Storages) plus application.yml ones not overridden; disabled ones are left out. */
  allStorages() {
    const s = this.state; const db = (s.cfg.storages || []);
    const size = v => { const m = /^\s*(\d+)\s*(B|KB|MB|GB)?\s*$/i.exec(v || ''); return m ? +m[1] * ({ B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[(m[2] || 'B').toUpperCase()]) : 0; };
    const fromDb = db.filter(x => x.enabled !== false && x.code).map(x => ({ name: x.code, type: x.type === 'S3' ? 's3' : 'local', source: 'db',
      location: x.type === 'S3' ? 's3://' + resolveEnv(x.bucket || '?') + '/' + resolveEnv(x.prefix || '') : resolveEnv(x.baseDir || '?'),
      allowedTypes: String(x.allowedTypes || '').split(',').map(v => v.trim()).filter(Boolean), maxSize: size(x.maxSize) }));
    const yml = ((s.catalog && s.catalog.configStorages) || []).filter(y => !db.some(x => x.code === y.name)).map(y => ({ ...y, source: 'yml' }));
    return [...fromDb, ...yml];
  }

  palette() {
    const cat = this.state.catalog;
    const prevName = (st, f) => { const p = f.steps.filter(x => x.order < st.order); return p.length ? p[p.length - 1].name : null; };
    return [
      { cat: 'Inbound', color: C.in, items: [
        ...this.schemaCodes().map(sc => ({ label: 'Validate · ' + sc, sub: 'request_schema_code', zone: 'in', apply: f => { f.reqSchema = sc; } })),
        ...cat.messageHandlers.map(h => ({ label: h, sub: 'request_handler', java: true, zone: 'in', apply: f => { f.reqHandler = h; } }))] },
      { cat: 'Downstream call', color: C.call, items: this.allTargets().map(t => ({ label: 'Call ' + t.code, sub: resolveEnv(t.base).replace(/^https?:\/\//, ''), kind: 'call', target: t.code })) },
      { cat: 'File storage', color: C.file, items: this.allStorages().map(d => ({ label: 'Store file · ' + d.name, sub: d.type + ' · ' + d.location.replace(/^file:/, ''), kind: 'call', target: d.name, store: true })) },
      { cat: 'Transform', color: C.tf, items: [{ label: 'Transform', sub: 're-map request + earlier steps for the next ones', kind: 'call', target: 'TRANSFORM' }] },
      { cat: 'Condition', color: C.cond, items: [{ label: 'Condition', sub: 'check values, route to a step or response', kind: 'call', target: 'CONDITION' }] },
      { cat: 'Database query', color: C.sql, items: (cat.sqlDatasources || []).map(d => ({ label: 'Query ' + d.name, sub: (d.gatewayDatabase ? 'gateway database' : 'datasource') + (d.readOnly ? ' · read-only' : ''), kind: 'call', target: d.name, sql: true })) },
      { cat: 'Step policy', color: C.step, items: [
        { label: 'Run only if…', sub: 'condition_expr', zone: 'step', apply: (st, f) => { const p = prevName(st, f); st.condition = p ? '${steps.' + p + ".status} == 200" : '${request.body.amount} > 0'; } },
        { label: 'Success check', sub: 'success_expr', zone: 'step', apply: st => { st.success = isSql(st) ? '${steps.' + st.name + '.body.rowCount} > 0' : '${steps.' + st.name + ".body.responseCode} == '00'"; } },
        { label: 'Continue on failure', sub: 'on_failure = CONTINUE', zone: 'step', apply: st => { st.onFailure = 'CONTINUE'; } },
        { label: 'Step timeout 3s', sub: 'timeout_ms = 3000', zone: 'step', apply: st => { st.timeout = '3000'; } },
        ...this.schemaCodes().map(sc => ({ label: 'Validate · ' + sc, sub: 'response_schema_code', zone: 'step', apply: st => { st.respSchema = sc; } })),
        ...cat.messageHandlers.map(h => ({ label: h, sub: 'request_handler', java: true, zone: 'step', apply: st => { st.reqHandler = h; } })),
        ...cat.bodyCodecs.map(h => ({ label: h, sub: 'body_codec', java: true, zone: 'step', apply: st => { if (!isSql(st)) st.bodyCodec = h; } }))] },
      { cat: 'Client response', color: C.out, items: [
        ...this.schemaCodes().map(sc => ({ label: 'Validate · ' + sc, sub: 'response_schema_code', zone: 'out', apply: f => { f.respSchema = sc; } })),
        { label: 'Respond 201 Created', sub: 'success_status = 201', zone: 'out', apply: f => { f.successStatus = '201'; } },
        ...cat.messageHandlers.map(h => ({ label: h, sub: 'response_handler', java: true, zone: 'out', apply: f => { f.respHandler = h; } }))] },
      { cat: 'Errors', color: C.err, items: cat.errorHandlers.map(h => ({ label: h.lookupCode ? 'Map codes via ' + h.lookupCode : h.name, sub: h.name, java: true, zone: 'err', apply: f => { f.errorHandler = h.name === 'defaultErrorHandler' ? '' : h.name; } })) },
      { cat: 'Flow', color: C.flow, items: [
        { label: 'Audit on', sub: 'audit_mode = ON', zone: 'flow', apply: f => { f.audit = 'ON'; } },
        { label: 'Audit off', sub: 'audit_mode = OFF', zone: 'flow', apply: f => { f.audit = 'OFF'; } },
        { label: 'Flow timeout 8s', sub: 'timeout_ms = 8000', zone: 'flow', apply: f => { f.timeout = '8000'; } }] }
    ].filter(c => c.items.length);
  }

  // ---------- schemas ----------
  schemaCodes() { return this.state.cfg.schemas.map(x => x.code).filter(Boolean); }
  sampleOf(f) { try { const t = this.sampleText(f); return t ? JSON.parse(t) : synthSample(f, this.state.cfg.lookups); } catch (e) { return synthSample(f, this.state.cfg.lookups); } }
  /** The last previewed client response body of {@code f}, if the Mapping tab has run one. */
  /**
   * The inspector field choosing where a response's HTTP status comes from: its fixed status, or an HTTP step's own
   * status passed through (a STATUS rule, kept in the response's mapping). {@code listOf} finds the rules in a draft.
   */
  statusSource(f, current, listOf) {
    const steps = f.steps.filter(x => !isSql(x) && !isStore(x) && !isLocal(x)).sort((a, b) => a.order - b.order);
    const options = [{ v: '', l: 'Fixed status (below)' }, ...steps.map(x => ({ v: x.name, l: 'Pass through · ' + x.name + "'s HTTP status" }))];
    const value = current ? (current.step || '__custom') : '';
    if (current && current.custom) options.push({ v: '__custom', l: 'Set by a STATUS rule (Mapping)' });
    if (current && current.step && !steps.some(x => x.name === current.step)) options.push({ v: current.step, l: 'Pass through · ' + current.step + ' (no such HTTP step)' });
    const rule = current && current.rule;
    const extras = rule ? [rule.em && 'error map ' + rule.em, rule.lookup && 'lookup ' + rule.lookup, rule.def && 'default ' + rule.def, rule.conv && 'converter'].filter(Boolean) : [];
    return { label: 'Status', col: 'STATUS rule', value, kind: 'select', options,
      onSet: (fl, v) => { if (v !== '__custom') setStatusFrom(listOf(fl), v); },
      hint: current && current.step ? 'The client gets the HTTP status ' + current.step + ' answered with' + (extras.length ? ' (' + extras.join(', ') + ')' : '') + ', whether it succeeded or failed. To translate statuses (e.g. 503 → 502), give the STATUS rule a lookup in Mapping.'
        : current ? 'A STATUS rule in this response\'s mapping sets the status.' : 'Or pass a step\'s own HTTP status through to the client.' };
  }

  responseExample(f) { const pv = this.state.preview; return pv && pv.key === f.code + '/' && pv.output ? pv.output.body : undefined; }
  openSchema(code) {
    this.setState({ screen: 'schemas', focusSchema: code });
    setTimeout(() => { const el = document.getElementById('schema-' + code); if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 50);
  }
  /** Buttons under a schema select: edit the chosen schema, or create one from the sample data and select it. */
  schemaActions(current, example, suggested, assign) {
    const out = [];
    if (current) out.push({ label: 'Edit ' + current + ' →', go: () => this.openSchema(current) });
    out.push({ label: '+ New schema', title: 'Generated from the sample context of the Mapping tab when there is one; check the types', go: () => {
      const codes = this.schemaCodes(); let code = suggested, k = 2; while (codes.includes(code)) code = suggested + '_' + (k++);
      const ex = example(); const fromSample = ex && typeof ex === 'object';
      const i = this.state.cfg.schemas.length;
      this.mut((fl, st, cfg) => { cfg.schemas.push({ code, desc: '', text: fromSample ? schemaDoc(ex) : SCHEMA_TEMPLATE }); assign(fl, code); return { example: fromSample ? { i, text: pretty(ex) } : null }; });
      this.openSchema(code);
    } });
    return out;
  }

  // ---------- problems ----------
  flowProblems(f) { return this.state.problems.filter(m => m.includes(`flow '${f.code}'`)); }
  problemTarget(msg, f) {
    const m = /step '([^']*)'/.exec(msg); const st = m && f.steps.find(x => x.name === m[1]);
    if (st) return { sel: { kind: 'step', id: st.id } };
    if (/mapping rule \d+ of flow '[^']*'(?! step)/.test(msg) || /response_/.test(msg)) return { sel: { kind: 'out' } };
    if (/error_handler/.test(msg)) return { sel: { kind: 'err' } };
    if (/request_/.test(msg)) return { sel: { kind: 'in' } };
    return { sel: { kind: 'flow' } };
  }

  // ---------- render ----------
  render(_, s) {
    if (s.phase === 'login' || s.phase === 'error') return this.renderLogin();
    if (s.cfg && s.catalog) STORE_NAMES = new Set(this.allStorages().map(x => x.name));
    if (s.cfg) SCHEMA_TEXT = Object.fromEntries(s.cfg.schemas.map(x => [x.code, x.text]));
    if (s.phase === 'loading' || !s.cfg) return html`<div style="height:100vh;display:grid;place-items:center;color:#6A6D75">Loading configuration…</div>`;
    const f = s.screen === 'flow' ? s.cfg.flows[s.cur] : null;
    return html`
      <div class=${this.ro ? 'ro' : ''} style="height:100vh;display:flex;flex-direction:column;background:#F4F3EF;overflow:hidden">
        ${this.renderHeader()}
        ${f && this.renderFlow(f)}
        ${s.screen === 'flows' && this.renderFlows()}
        ${s.screen === 'targets' && this.renderTargets()}
        ${s.screen === 'lookups' && this.renderLookups()}
        ${s.screen === 'schemas' && this.renderSchemas()}
        ${s.screen === 'errormaps' && this.renderErrorMaps()}
        ${s.screen === 'storages' && this.renderStorages()}
        ${s.screen === 'audit' && this.renderAudit()}
        ${s.toast && this.renderToast()}
        ${s.confirm && this.renderConfirm()}
        ${s.appModal && this.renderAppModal()}
        ${s.specModal && this.renderSpecModal()}
        ${s.catalog.assistantEnabled && s.assistant && s.assistant.open && this.renderAssistant()}
      </div>`;
  }

  renderLogin() {
    const s = this.state;
    const go = e => { e.preventDefault(); const t = s.tokenInput.trim(); if (!t) return; storage.set(TOKEN_KEY, t); this.setState({ token: t, loginError: '' }, () => this.load()); };
    return html`
      <div style="height:100vh;display:grid;place-items:center;padding:16px">
        <form onSubmit=${go} style="width:100%;max-width:380px;background:#fff;border:1px solid #E4E1D8;border-radius:12px;padding:24px;display:flex;flex-direction:column;gap:14px">
          <div style="display:flex;align-items:center;gap:10px">
            <div style=${`width:24px;height:24px;border-radius:6px;background:${C.call};display:grid;place-items:center;font:600 11px ${MONO};color:#17181C`}>{}</div>
            <span style="font-weight:600;font-size:15px">Gateway Studio</span>
          </div>
          <div style="font-size:12.5px;color:#6A6D75;line-height:1.45">Enter the admin token (${mono('gateway.admin.token')}). It stays in this browser tab only.</div>
          <input class="inp" type="password" autofocus value=${s.tokenInput} onInput=${e => this.setState({ tokenInput: e.currentTarget.value })} placeholder="X-Admin-Token" style=${inputStyle(36)}/>
          ${s.loginError && html`<div style="font-size:12px;color:oklch(0.5 0.18 25)">${s.loginError}</div>`}
          <button class="btn-dark" type="submit" style="border:0;background:#17181C;color:#fff;border-radius:7px;padding:10px 14px;cursor:pointer;font-weight:500">Open studio</button>
        </form>
      </div>`;
  }

  renderHeader() {
    const s = this.state; const dirty = this.dirty();
    const nav = [['Flows', 'flows'], ['Target systems', 'targets'], ['Lookups', 'lookups'], ['Schemas', 'schemas'], ['Error maps', 'errormaps'], ['Storages', 'storages'], ['Audit trail', 'audit']].map(([label, k]) => {
      const on = s.screen === k || (k === 'flows' && s.screen === 'flow');
      return html`<button onClick=${() => this.setState({ screen: k }, () => { if (k === 'audit') this.loadAudit(); })} style=${`border:0;background:${on ? '#2B2D33' : 'transparent'};color:${on ? '#FFFFFF' : '#A4A6AC'};padding:6px 11px;border-radius:6px;cursor:pointer;font-weight:500`}>${label}</button>`;
    });
    const n = s.problems.length;
    return html`
      <header style="height:52px;flex:none;display:flex;align-items:center;gap:22px;padding:0 16px;background:#17181C;color:#F4F3EF">
        <div style="display:flex;align-items:center;gap:10px">
          <div style=${`width:24px;height:24px;border-radius:6px;background:${C.call};display:grid;place-items:center;font:600 11px ${MONO};color:#17181C`}>{}</div>
          <span style="font-weight:600;letter-spacing:-0.01em;font-size:14px">Gateway Studio</span>
        </div>
        <nav style="display:flex;gap:2px">${nav}</nav>
        <div style="flex:1"></div>
        ${this.ro && html`<span title="gateway.studio.mode=view-only: browse only; saving and test runs are disabled" style=${`font:600 11px ${MONO};letter-spacing:.06em;color:#17181C;background:oklch(0.85 0.1 85);padding:4px 9px;border-radius:6px`}>VIEW ONLY</span>`}
        ${dirty && html`<span style=${`font:12px ${MONO};color:oklch(0.8 0.12 75)`}>unsaved changes</span>`}
        ${dirty && html`<button onClick=${() => this.discard()} style="border:1px solid #3A3C43;background:none;color:#C9CBD1;padding:6px 11px;border-radius:7px;cursor:pointer">Discard</button>`}
        <div style=${`font:12px ${MONO};color:#8E9097`}>${location.host}</div>
        ${s.catalog.assistantEnabled && html`<button onClick=${() => this.toggleAssistant()} title="Ask the project assistant" style=${`display:flex;align-items:center;gap:7px;border:1px solid #3A3C43;background:${s.assistant && s.assistant.open ? '#2B2D33' : 'none'};color:#E9E7E1;padding:6px 11px;border-radius:7px;cursor:pointer;font-weight:500`}><span style=${`font:600 11px ${MONO};color:${C.call}`}>?</span>Ask</button>`}
        <button class="btn-acc ro-hide" disabled=${s.saving} onClick=${() => this.save()} title=${n ? n + ' problem(s): the save would be rejected' : 'Write to the database and reload'} style=${`display:flex;align-items:center;gap:8px;border:0;background:${C.call};color:#17181C;padding:7px 12px;border-radius:7px;cursor:pointer;font-weight:600`}>
          ${s.saving ? 'Saving…' : 'Save & reload'}
          ${n > 0 && html`<span style=${`font:600 10px ${MONO};background:#17181C;color:#fff;border-radius:9px;padding:2px 6px`}>${n}</span>`}
        </button>
      </header>`;
  }

  renderConfirm() {
    const c = this.state.confirm;
    return html`
      <div onClick=${() => this.setState({ confirm: null })} style="position:fixed;inset:0;z-index:50;background:rgba(23,24,28,.45);display:grid;place-items:center;padding:16px">
        <div role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" onClick=${e => e.stopPropagation()} style="width:min(420px,100%);background:#fff;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.3);overflow:hidden">
          <div style="padding:18px 20px 6px;display:flex;gap:12px;align-items:flex-start">
            <div style=${`width:30px;height:30px;flex:none;border-radius:8px;background:oklch(0.95 0.04 25);color:${C.err};display:grid;place-items:center;font:700 15px ${MONO}`}>!</div>
            <div style="min-width:0">
              <div id="confirm-title" style="font-size:15px;font-weight:600;letter-spacing:-0.01em;word-break:break-word">${c.title}</div>
              <div style="margin-top:6px;font-size:12.5px;color:#6A6D75;line-height:1.5;word-break:break-word">${c.body}</div>
            </div>
          </div>
          <div style="padding:16px 20px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button id="confirm-cancel" class="btn-line" onClick=${() => this.setState({ confirm: null })} style="border:1px solid #E4E1D8;background:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:500">Cancel</button>
            <button id="confirm-ok" onClick=${() => this.confirmed()} style=${`border:0;background:${C.err};color:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:600`}>${c.ok}</button>
          </div>
        </div>
      </div>`;
  }

  renderToast() {
    const t = this.state.toast;
    return html`
      <div style="position:fixed;right:20px;bottom:20px;width:min(440px,calc(100vw - 32px));background:#17181C;color:#E9E7E1;border-radius:10px;box-shadow:0 12px 40px rgba(0,0,0,.25);overflow:hidden;z-index:10">
        <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid #2B2D33">
          <span style=${`font:600 11px ${MONO};color:#17181C;background:${t.color};padding:2px 7px;border-radius:4px`}>${t.status}</span>
          <span style=${`font:12px ${MONO};color:#8E9097`}>${t.title || 'PUT /studio/api/config'}</span>
          <span style="flex:1"></span>
          <button onClick=${() => this.setState({ toast: null })} style="border:0;background:none;color:#8E9097;cursor:pointer;font-size:15px">×</button>
        </div>
        <pre style=${`margin:0;padding:12px 14px;max-height:240px;overflow:auto;font:11.5px/1.55 ${MONO};white-space:pre-wrap;word-break:break-word`}>${t.body}</pre>
        <div style="padding:0 14px 12px;font-size:11.5px;color:#8E9097">${t.note}</div>
      </div>`;
  }

  // ---------- flows list ----------
  /** Applications with their flows (index in cfg.flows); a flow naming an unknown application gets a section too. */
  appSections() {
    const cfg = this.state.cfg; const apps = [...(cfg.applications || [])];
    cfg.flows.forEach(f => { const c = f.application || 'DEFAULT'; if (!apps.some(a => a.code === c)) apps.push({ code: c, name: '', description: '', missing: true }); });
    return apps.sort((a, b) => a.code.localeCompare(b.code)).map(a => ({ app: a, flows: cfg.flows.map((f, i) => ({ f, i })).filter(x => (x.f.application || 'DEFAULT') === a.code) }));
  }

  /** New flow in application {@code code}, opened right away. */
  addFlow(code) {
    this.mutCfg(cfg => {
      let k = 1; while (cfg.flows.some(x => x.code === 'NEW_FLOW_' + k || x.path === '/v1/new-' + k)) k++;
      // service_code is required and unique within the application: take the first free two-digit code
      const used = new Set(cfg.flows.filter(x => x.application === code).map(x => x.serviceCode));
      let n = 1; while (n < 100 && used.has(String(n).padStart(2, '0'))) n++;
      cfg.flows.push({ code: 'NEW_FLOW_' + k, name: 'New flow', method: 'GET', path: '/v1/new-' + k, reqSchema: '', respSchema: '', reqHandler: '', respHandler: '', errorHandler: '', successStatus: '200', timeout: '', audit: 'INHERIT', enabled: true, steps: [], response: [], responses: [], application: code, serviceCode: n < 100 ? String(n).padStart(2, '0') : '', rv: rvIn(null) });
      setTimeout(() => this.setState({ cur: cfg.flows.length - 1, screen: 'flow', tab: 'pipeline', sel: { kind: 'flow' }, scope: 'resp' }), 0);
    });
  }

  /** Opens the application dialog: mode 'flow' (choose or create the application of a new flow), 'new' or 'edit'. */
  openAppModal(mode, app) {
    const apps = this.state.cfg.applications || [];
    this.setState({ appModal: mode === 'edit' ? { mode, orig: app.code, code: app.code, name: app.name, description: app.description, error: '' }
      : { mode, pick: mode === 'flow' && apps.length ? apps[0].code : '+new', code: '', name: '', description: '', error: '' } });
  }

  saveAppModal() {
    const m = this.state.appModal; const apps = this.state.cfg.applications || [];
    const creating = m.mode === 'new' || (m.mode === 'flow' && m.pick === '+new');
    if (m.mode === 'flow' && !creating) { this.setState({ appModal: null }); this.addFlow(m.pick); return; }
    const code = (m.code || '').trim();
    const err = !code ? 'Give the application a code.' : !/^[A-Z][A-Z0-9_]*$/.test(code) ? 'Code: capitals, digits and _, starting with a letter.'
      : apps.some(a => a.code === code && a.code !== m.orig) ? 'Application ' + code + ' already exists.' : '';
    if (err) { this.setState({ appModal: { ...m, error: err } }); return; }
    this.mutCfg(cfg => {
      cfg.applications = cfg.applications || [];
      if (m.mode === 'edit') {
        const a = cfg.applications.find(x => x.code === m.orig); if (!a) return;
        a.code = code; a.name = m.name; a.description = m.description;
        if (code !== m.orig) cfg.flows.forEach(f => { if (f.application === m.orig) f.application = code; });
      } else cfg.applications.push({ code, name: m.name, description: m.description });
    });
    this.setState({ appModal: null });
    if (m.mode === 'flow') setTimeout(() => this.addFlow(code), 0);
  }

  renderAppModal() {
    const m = this.state.appModal; const apps = this.state.cfg.applications || [];
    const set = patch => this.setState({ appModal: { ...m, ...patch, error: '' } });
    const creating = m.mode !== 'flow' || m.pick === '+new';
    const title = m.mode === 'edit' ? 'Edit application ' + m.orig : m.mode === 'new' ? 'New application' : 'New flow: which application?';
    const field = (label, key, extra = {}) => html`<label style="display:flex;flex-direction:column;gap:4px"><span style="font-size:12px;font-weight:500">${label}</span>
      ${extra.area ? html`<textarea class="inp" rows="2" value=${m[key] || ''} onInput=${e => set({ [key]: e.currentTarget.value })} style="border:1px solid #E4E1D8;border-radius:6px;padding:7px 9px;font-size:12.5px;background:#FAF9F6;resize:vertical"></textarea>`
        : html`<input class="inp" value=${m[key] || ''} placeholder=${extra.ph || ''} onInput=${e => set({ [key]: extra.upper ? e.currentTarget.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') : e.currentTarget.value })} style=${inputStyle(34, 12.5)}/>`}
      ${extra.hint && html`<span style="font-size:11px;color:#9A9CA2">${extra.hint}</span>`}</label>`;
    return html`
      <div onClick=${() => this.setState({ appModal: null })} style="position:fixed;inset:0;z-index:50;background:rgba(23,24,28,.45);display:grid;place-items:center;padding:16px">
        <div role="dialog" aria-modal="true" onClick=${e => e.stopPropagation()} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ appModal: null }); if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') this.saveAppModal(); }} style="width:min(460px,100%);background:#fff;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.3);overflow:hidden">
          <div style="padding:18px 20px 4px;font-size:15px;font-weight:600">${title}</div>
          <div style="padding:6px 20px 0;font-size:12px;color:#6A6D75;line-height:1.5">${m.mode === 'flow' ? 'Every flow belongs to an application, so its configuration can be exported and moved as one unit.' : 'Groups flows. Export it to move its flows, steps and mapping rules (with the target systems, lookups, schemas and storages they use) to another environment.'}</div>
          <div style="padding:14px 20px 0;display:flex;flex-direction:column;gap:11px">
            ${m.mode === 'flow' && html`<label style="display:flex;flex-direction:column;gap:4px"><span style="font-size:12px;font-weight:500">Application</span>
              <select id="app-pick" value=${m.pick} onChange=${e => set({ pick: e.currentTarget.value })} style=${inputStyle(34, 12.5)}>
                ${apps.map(a => html`<option value=${a.code}>${a.code}${a.name ? ' · ' + a.name : ''}</option>`)}
                <option value="+new">+ New application…</option>
              </select></label>`}
            ${creating && field('Code', 'code', { upper: true, ph: 'CORE_BANKING_API', hint: m.mode === 'edit' ? 'Renaming moves its flows along.' : 'Capitals, digits and _ (gw_application.code).' })}
            ${creating && field('Name', 'name', { ph: 'Core banking API' })}
            ${creating && field('Description', 'description', { area: true })}
            ${m.error && html`<div style=${`font:11.5px ${MONO};color:${C.err}`}>${m.error}</div>`}
          </div>
          <div style="padding:16px 20px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button class="btn-line" onClick=${() => this.setState({ appModal: null })} style="border:1px solid #E4E1D8;background:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:500">Cancel</button>
            <button id="app-ok" class="btn-dark" onClick=${() => this.saveAppModal()} style="border:0;background:#17181C;color:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:600">${m.mode === 'edit' ? 'Save' : m.mode === 'new' ? 'Create application' : creating ? 'Create and add flow' : 'Add flow'}</button>
          </div>
        </div>
      </div>`;
  }

  async exportApp(code, format) {
    const err = await this.download('api/applications/' + encodeURIComponent(code) + '/export?format=' + format, code + '.' + (format === 'liquibase' ? 'xml' : format));
    if (err) this.setState({ toast: { status: 'Export', title: 'Export ' + code, color: 'oklch(0.72 0.15 25)', body: err, note: '' } });
  }

  /** Only the chosen flows (and the shared items they use): applying it leaves the other flows as they are. */
  async exportFlows(codes, format) {
    const name = (codes.length === 1 ? codes[0] : codes.length + '-flows') + '.' + (format === 'liquibase' ? 'xml' : format);
    const err = await this.download('api/flows/export?format=' + format + '&codes=' + codes.map(encodeURIComponent).join(','), name);
    if (err) this.setState({ toast: { status: 'Export', title: 'Export ' + codes.join(', '), color: 'oklch(0.72 0.15 25)', body: err, note: '' } });
  }

  /** An application export or a flows export (JSON), told apart by its format. */
  importFile(text) {
    let d; try { d = JSON.parse(text); } catch (e) { d = null; }
    if (d && d.format === 'json-gateway-flows') this.importFlows(d); else this.importApp(d);
  }

  /** Shared items of an import: added when missing, kept (with a note) when this gateway has a different one. */
  mergeShared(cfg, inc, notes) {
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const merge = (list, item, what) => { const e = list.find(x => x.code === item.code); if (!e) { list.push(item); notes.push(what + ' ' + item.code + ' added'); } else if (!same(e, item)) notes.push(what + ' ' + item.code + ' already exists here and differs: kept this gateway\'s'); };
    inc.targets.forEach(t => merge(cfg.targets, t, 'target system'));
    inc.schemas.forEach(x => merge(cfg.schemas, x, 'schema'));
    inc.storages.forEach(x => merge(cfg.storages = cfg.storages || [], x, 'storage'));
    (inc.errorMaps || []).forEach(x => merge(cfg.errorMaps = cfg.errorMaps || [], x, 'error map'));
    Object.keys(inc.lookups).forEach(code => { if (!cfg.lookups[code]) { cfg.lookups[code] = inc.lookups[code]; notes.push('lookup ' + code + ' added'); } else if (!same(cfg.lookups[code], inc.lookups[code])) notes.push('lookup ' + code + ' already exists here and differs: kept this gateway\'s'); });
  }

  /** What an import still needs on this gateway, as toast lines. */
  importNeeds(d) {
    return [...Object.entries(d.requires || {}).filter(([, v]) => v && v.length).map(([k, v]) => 'needs ' + k + ': ' + v.join(', ')),
      ...(d.replacedSecrets && d.replacedSecrets.length ? ['set these environment variables: ' + d.replacedSecrets.join(', ')] : [])];
  }

  /**
   * Loads exported flows (JSON) as unsaved changes: each replaces the flow with the same code, the other flows stay;
   * their applications and shared items are added when missing. Nothing is written until Save & reload.
   */
  importFlows(d) {
    const inc = fromApi({ flows: d.flows || [], targets: d.targets || [], lookups: d.lookups || [], schemas: d.schemas || [], storages: d.storages || [], errorMaps: d.errorMaps || [], applications: d.applications || [] });
    const notes = []; let added = 0, replaced = 0;
    this.mutCfg(cfg => {
      cfg.applications = cfg.applications || [];
      inc.applications.forEach(a => { if (!cfg.applications.some(x => x.code === a.code)) { cfg.applications.push(a); notes.push('application ' + a.code + ' added'); } });
      inc.flows.forEach(f => {
        const i = cfg.flows.findIndex(x => x.code === f.code);
        if (i >= 0) { if ((cfg.flows[i].application || 'DEFAULT') !== (f.application || 'DEFAULT')) notes.push('flow ' + f.code + ' moved here from ' + cfg.flows[i].application); cfg.flows[i] = f; replaced++; } else { cfg.flows.push(f); added++; }
      });
      this.mergeShared(cfg, inc, notes);
    });
    this.setState({ toast: { status: 'Imported', title: 'Import ' + inc.flows.map(f => f.code).join(', ') + ' · not saved yet', color: 'oklch(0.78 0.13 155)',
      body: [added + ' flow(s) added, ' + replaced + ' replaced; other flows unchanged', ...notes, ...this.importNeeds(d)].join('\n'),
      note: 'Review, then Save & reload: the save validates it like any edit.' } });
  }

  /**
   * Loads an exported application (JSON) into the page as unsaved changes: the application and its flows replace
   * those with the same codes (its other flows are removed), shared items are added when missing and kept when this
   * gateway already has them. Nothing is written until Save & reload, which validates it like any edit.
   */
  importApp(d) {
    const fail = msg => this.setState({ toast: { status: 'Import', title: 'Import application', color: 'oklch(0.72 0.15 25)', body: msg, note: '' } });
    if (!d || d.format !== 'json-gateway-application' || !d.application || !d.application.code) { fail('Not an export (a JSON file from Flows → Export → JSON).'); return; }
    const inc = fromApi({ flows: d.flows || [], targets: d.targets || [], lookups: d.lookups || [], schemas: d.schemas || [], storages: d.storages || [], errorMaps: d.errorMaps || [], applications: [d.application] });
    const app = inc.applications[0]; const notes = []; let added = 0, replaced = 0, removed = 0;
    this.mutCfg(cfg => {
      cfg.applications = cfg.applications || [];
      const ex = cfg.applications.find(a => a.code === app.code);
      if (ex) { ex.name = app.name; ex.description = app.description; } else cfg.applications.push(app);
      const codes = new Set(inc.flows.map(f => f.code));
      const before = cfg.flows.length;
      cfg.flows = cfg.flows.filter(f => (f.application || 'DEFAULT') !== app.code || codes.has(f.code)); removed = before - cfg.flows.length;
      inc.flows.forEach(f => {
        f.application = app.code; const i = cfg.flows.findIndex(x => x.code === f.code);
        if (i >= 0) { if ((cfg.flows[i].application || 'DEFAULT') !== app.code) notes.push('flow ' + f.code + ' moved here from ' + cfg.flows[i].application); cfg.flows[i] = f; replaced++; } else { cfg.flows.push(f); added++; }
      });
      this.mergeShared(cfg, inc, notes);
    });
    this.setState({ toast: { status: 'Imported', title: 'Import ' + app.code + ' · not saved yet', color: 'oklch(0.78 0.13 155)',
      body: [added + ' flow(s) added, ' + replaced + ' replaced' + (removed ? ', ' + removed + ' removed (not in the file)' : ''), ...notes, ...this.importNeeds(d)].join('\n'),
      note: 'Review, then Save & reload: the save validates it like any edit.' } });
  }

  renderFlows() {
    const s = this.state; const base = s.catalog.apiBasePath; const dirty = this.dirty();
    const open = i => () => this.setState({ screen: 'flow', tab: 'pipeline', cur: i, sel: { kind: 'flow' }, scope: 'resp', preview: null });
    const grid = 'display:grid;grid-template-columns:18px minmax(0,2.4fr) minmax(0,1.4fr) 70px minmax(0,1.5fr) 80px 90px;gap:12px';
    // flows ticked for "export selected"; a code no longer in the configuration (deleted, renamed) drops out
    const sel = (s.flowSel || []).filter(c => s.cfg.flows.some(f => f.code === c));
    const setSel = codes => this.setState({ flowSel: codes });
    const tick = (codes, on) => setSel(on ? [...new Set([...sel, ...codes])] : sel.filter(c => !codes.includes(c)));
    const box = (codes, title) => { const on = codes.length > 0 && codes.every(c => sel.includes(c));
      return html`<input type="checkbox" class="ro-ok" title=${title} checked=${on} disabled=${codes.length === 0} onClick=${e => { e.stopPropagation(); tick(codes, !on); }} style="margin:0;cursor:pointer;accent-color:#17181C"/>`; };
    const other = s.problems.filter(m => !s.cfg.flows.some(f => m.includes(`flow '${f.code}'`)) && !/^(target system|lookup|json schema|error map|storage) '/.test(m));
    const small = (label, onClick, disabled, title, cls = 'btn-line') => html`<button class=${cls} disabled=${disabled} title=${title || ''} onClick=${onClick} style="border:1px solid #E4E1D8;background:#fff;color:#17181C;border-radius:7px;padding:5px 10px;cursor:pointer;font-weight:500;font-size:12px;white-space:nowrap">${label}</button>`;
    const pickFile = () => { const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json'; inp.onchange = async () => { const f = inp.files && inp.files[0]; if (f) this.importFile(await f.text()); }; inp.click(); };
    const q = (s.flowQ || '').trim().toLowerCase();
    const has = v => String(v == null ? '' : v).toLowerCase().includes(q);
    const flowHit = x => has(x.code) || has(x.name) || has(x.method + ' ' + base + x.path) || has(x.path) || has(x.errorHandler || 'defaultErrorHandler')
      || x.steps.some(st => has(st.target) || has(st.name));
    const all = this.appSections();
    const total = s.cfg.flows.length;
    // an application that matches keeps all its flows; otherwise only its matching flows, and none = hidden
    const sections = !q ? all : all.map(sec => (has(sec.app.code) || has(sec.app.name) ? sec : { ...sec, flows: sec.flows.filter(({ f }) => flowHit(f)) }))
      .filter(sec => sec.flows.length > 0);
    const shown = sections.reduce((a, sec) => a + sec.flows.length, 0);
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1080px;margin:0 auto">
          ${pageHead('Flows', html`Flows grouped by application; one flow per inbound endpoint under ${mono(base)}. Rows in ${mono('gw_application')} and ${mono('gw_flow')}.`, '+ New flow', () => this.openAppModal('flow'))}
          <div style="margin-top:16px;display:flex;align-items:center;gap:10px">
            <input id="list-search" class="inp ro-ok" value=${s.flowQ || ''} onInput=${e => this.setState({ flowQ: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ flowQ: '' }); }}
              placeholder="Search code, name, path, application or target system…  ( / )" style=${inputStyle(34, 12.5) + ';max-width:460px'}/>
            <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${q ? shown + ' of ' + total : total} flow${total === 1 ? '' : 's'}${q ? ' in ' + sections.length + ' application' + (sections.length === 1 ? '' : 's') : ''}</span>
          </div>
          <div style="margin-top:12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#6A6D75">
            <span class="ro-hide" style="display:flex;gap:8px">${small('+ New application', () => this.openAppModal('new'))}${small('Import…', pickFile, false, 'Load a JSON export (an application or selected flows) as unsaved changes')}</span>
            <span style="flex:1"></span>
            <span title="One document for every live endpoint, built from the API description (Swagger)">API specification of all endpoints</span>
            ${['docx:Word', 'pdf:PDF', 'md:Markdown'].map(x => { const [fmt, label] = x.split(':'); return small(label, () => this.openSpecModal(fmt), dirty, dirty ? 'Save & reload first: the spec comes from the live configuration' : 'Choose the applications and endpoints, then generate'); })}
          </div>
          ${sel.length > 0 && html`
          <div style="margin-top:12px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:9px 14px;background:#F4F2EC;border:1px solid #E4E1D8;border-radius:9px;font-size:12px">
            <span style=${`font:600 12px ${MONO}`}>${sel.length} flow${sel.length === 1 ? '' : 's'} selected</span>
            <span title=${sel.join(', ')} style=${`font:11.5px ${MONO};color:#6A6D75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:420px`}>${sel.join(', ')}</span>
            <span style="flex:1"></span>
            <span style="display:flex;align-items:center;gap:6px;color:#6A6D75">Export only these
              ${[['json', 'JSON'], ['sql', 'SQL'], ['liquibase', 'Liquibase']].map(([fmt, label]) => small(label, () => this.exportFlows(sel, fmt), dirty, dirty ? 'Save & reload first: the export reads the saved configuration' : 'Applying it replaces only these flows; the other flows stay as they are'))}
            </span>
            ${small('Clear', () => setSel([]))}
          </div>`}
          ${sections.map(({ app, flows }) => html`
          <div style="margin-top:18px;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:auto">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 16px;background:#FAF9F6;border-bottom:1px solid #EFEDE6;min-width:760px">
              <span style=${`font:600 10px ${MONO};letter-spacing:.06em;color:#fff;background:#3E4047;padding:3px 7px;border-radius:4px`}>APP</span>
              <span style=${`font:600 13px ${MONO}`}>${app.code}</span>
              ${app.name && html`<span style="font-weight:500">${app.name}</span>`}
              ${(() => { const n = s.cfg.flows.filter(x => (x.application || 'DEFAULT') === app.code).length; return html`<span style=${`font:11px ${MONO};color:#9A9CA2`}>${flows.length < n ? flows.length + ' of ' + n : n} flow${n === 1 ? '' : 's'}</span>`; })()}
              ${app.missing && html`<span style=${`font:11px ${MONO};color:${C.err}`}>not defined: + New application with this code</span>`}
              <span style="flex:1"></span>
              <span class="ro-hide" style="display:flex;gap:6px">
                ${small('+ Flow', () => this.addFlow(app.code), app.missing)}
                ${!app.missing && small('Edit', () => this.openAppModal('edit', app))}
                ${!app.missing && small('Delete', () => this.ask('Delete application ' + app.code + '?', 'Only an application without flows can be deleted. Nothing changes in the database until Save & reload.', () => this.mutCfg(cfg => { cfg.applications = cfg.applications.filter(a => a.code !== app.code); })), flows.length > 0, flows.length ? 'Move or delete its flows first' : '', 'btn-line btn-del')}
              </span>
              <span style="display:flex;align-items:center;gap:6px;color:#6A6D75">Export
                ${[['json', 'JSON'], ['sql', 'SQL'], ['liquibase', 'Liquibase']].map(([fmt, label]) => small(label, () => this.exportApp(app.code, fmt), dirty || app.missing, dirty ? 'Save & reload first: the export reads the saved configuration' : 'Its flows, steps, rules and the shared items they use'))}
              </span>
            </div>
            ${app.description && html`<div style="padding:8px 16px;font-size:12px;color:#6A6D75;border-bottom:1px solid #F3F1EC;min-width:760px">${app.description}</div>`}
            ${flows.length > 0 && html`<div style=${`${grid};min-width:760px;padding:8px 16px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2;border-bottom:1px solid #EFEDE6`}>
              ${box(flows.map(({ f }) => f.code), 'Select all flows of ' + app.code + ' shown here')}<span>ENDPOINT</span><span>CODE</span><span>STEPS</span><span>ERROR HANDLER</span><span>AUDIT</span><span>ENABLED</span>
            </div>`}
            ${flows.length === 0 && html`<div style="padding:16px;color:#6A6D75;font-size:12.5px;min-width:760px">No flows yet. <b>+ Flow</b> adds one to this application.</div>`}
            ${flows.map(({ f: x, i }) => {
              const np = this.flowProblems(x).length;
              return html`
              <div class="row" onClick=${open(i)} style=${`${grid};min-width:760px;align-items:center;padding:12px 16px;border-bottom:1px solid #F3F1EC;cursor:pointer`}>
                ${box([x.code], 'Select for export')}
                <div style="display:flex;align-items:center;gap:9px;min-width:0">
                  <span style=${`width:48px;text-align:center;flex:none;font:600 10px ${MONO};color:#fff;background:${MC[x.method] || '#555'};padding:3px 0;border-radius:4px`}>${x.method}</span>
                  <span style=${`font:12.5px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${base}${x.path}</span>
                  ${np > 0 && html`<span title=${np + ' problem(s)'} style=${`flex:none;min-width:16px;height:16px;border-radius:8px;padding:0 4px;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>${np}</span>`}
                </div>
                <div style="min-width:0"><div style=${`font:500 12px ${MONO};overflow:hidden;text-overflow:ellipsis`}>${x.code}</div><div style="font-size:11.5px;color:#9A9CA2">${x.name}</div></div>
                <span style=${`font:12px ${MONO}`}>${x.steps.length}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75;overflow:hidden;text-overflow:ellipsis`}>${x.errorHandler || 'defaultErrorHandler'}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>${x.audit}</span>
                ${toggle(x.enabled, e => { e.stopPropagation(); this.mutCfg(cfg => { cfg.flows[i].enabled = !cfg.flows[i].enabled; }); })}
              </div>`;
            })}
          </div>`)}
          ${sections.length === 0 && html`<div style="margin-top:20px;padding:26px;border:1.5px dashed #C9C6BC;border-radius:10px;color:#6A6D75;text-align:center;font-size:12.5px">${q ? html`Nothing matches “${s.flowQ}”. Esc clears the search.` : html`No applications yet. <b>+ New flow</b> starts by naming its application.`}</div>`}
          ${other.length > 0 && html`
            <div style="margin-top:16px;background:#fff;border:1px solid oklch(0.85 0.06 25);border-radius:9px;overflow:hidden">
              <div style="padding:8px 12px;background:oklch(0.96 0.025 25);font-weight:600;color:oklch(0.45 0.17 25);font-size:12px">Other problems · a save would be rejected</div>
              ${other.map(m => html`<div style=${`padding:7px 12px;border-top:1px solid #F1EFE9;font:11px/1.45 ${MONO}`}>${m}</div>`)}
            </div>`}
        </div>
      </div>`;
  }

  // ---------- target systems ----------
  renderTargets() {
    const s = this.state; const cat = s.catalog;
    const used = code => s.cfg.flows.reduce((a, x) => a + x.steps.filter(y => y.target === code).length, 0);
    const T = (i, fn) => this.mutCfg(cfg => fn(cfg.targets[i], cfg));
    const val = e => e.currentTarget.value;
    const newTarget = () => { let k = 1; while (s.cfg.targets.some(x => x.code === 'NEW_SYSTEM_' + k)) k++; const code = 'NEW_SYSTEM_' + k;
      this.mutCfg(cfg => { cfg.targets.push({ code, base: '${' + code + '_URL:http://localhost:9000}', connect: '3000', read: '10000', bodyCodec: '', enabled: true, headers: [], tls: { ...TLS0 } }); });
      this.setState({ tgtOpen: code, tgtQ: '' }); };
    const yml = (cat.configTargets || []);
    const q = (s.tgtQ || '').trim().toLowerCase();
    const hit = (...parts) => !q || parts.some(x => String(x == null ? '' : x).toLowerCase().includes(q));
    const rows = [
      ...s.cfg.targets.map((t, i) => ({ t, i, db: true, code: t.code, base: t.base, resolved: resolveEnv(t.base), connect: t.connect, read: t.read, codec: t.bodyCodec, tls: (t.tls && t.tls.mode) || 'VERIFY', headers: t.headers.map(h => h.n).filter(Boolean), enabled: t.enabled !== false })),
      ...yml.map(t => ({ t, db: false, code: t.code, base: t.baseUrl, resolved: t.baseUrl, connect: t.connectTimeoutMs, read: t.readTimeoutMs, codec: t.bodyCodec, tls: '', headers: t.headers || [], enabled: true,
        overridden: s.cfg.targets.some(d => d.code === t.code && d.enabled !== false) }))
    ].filter(r => hit(r.code, r.base, r.resolved, r.codec, r.tls, r.headers.join(' '), r.db ? '' : 'application.yml'));
    const total = s.cfg.targets.length + yml.length;
    const grid = 'display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,2.2fr) 110px minmax(0,0.9fr) 70px minmax(0,1fr) 60px 64px;gap:12px;align-items:center';
    const th = t => html`<span>${t}</span>`;
    const chipS = (t, c, b) => html`<span style=${`font:600 10px ${MONO};color:${c};background:${b};padding:2px 6px;border-radius:4px;white-space:nowrap`}>${t}</span>`;
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1180px;margin:0 auto">
          ${pageHead('Target systems', html`Downstream base URLs, timeouts and fixed headers. A change takes effect on save. Use ${mono('${ENV:default}')} to keep secrets and per-environment addresses out of the database; placeholders resolve on the server. ${mono('gw_target_system')}`, '+ New target system', newTarget)}
          <div style="margin-top:18px;display:flex;align-items:center;gap:10px">
            <input id="target-search" class="inp ro-ok" value=${s.tgtQ || ''} onInput=${e => this.setState({ tgtQ: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ tgtQ: '' }); }}
              placeholder="Search code, URL, codec, TLS or header…  ( / )" style=${inputStyle(34, 12.5) + ';max-width:420px'}/>
            <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${q ? rows.length + ' of ' + total : total} target system${total === 1 ? '' : 's'}</span>
          </div>
          <div style="margin-top:12px;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:auto">
            <div style=${`${grid};min-width:940px;padding:10px 16px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2;border-bottom:1px solid #EFEDE6`}>
              ${th('CODE')}${th('BASE URL')}${th('TIMEOUTS (MS)')}${th('CODEC')}${th('TLS')}${th('HEADERS')}${th('USED BY')}${th('ENABLED')}
            </div>
            ${rows.length === 0 && html`<div style="padding:22px 16px;color:#6A6D75;font-size:12.5px">${q ? html`Nothing matches “${s.tgtQ}”.` : 'No target systems yet.'}</div>`}
            ${rows.map(r => {
              const t = r.t, i = r.i;
              const errs = r.db ? s.problems.filter(m => m.includes(`target system '${t.code}'`) && !m.includes('(application config)')) : [];
              const open = r.db && s.tgtOpen === t.code;
              const resolved = r.resolved;
              return html`
              <div class="row" onClick=${() => r.db && this.setState({ tgtOpen: open ? null : t.code })} style=${`${grid};min-width:940px;padding:11px 16px;border-bottom:1px solid #F3F1EC;cursor:${r.db ? 'pointer' : 'default'};background:${open ? '#FAF9F6' : r.db ? '' : '#FCFBF8'};opacity:${r.overridden ? 0.55 : 1}`}>
                <div style="display:flex;align-items:center;gap:7px;min-width:0">
                  <span style=${`font:${r.db ? 600 : 500} 12.5px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${r.code}</span>
                  ${errs.length > 0 && html`<span title=${errs.join('\n')} style=${`flex:none;min-width:16px;height:16px;border-radius:8px;padding:0 4px;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>${errs.length}</span>`}
                  ${!r.db && chipS(r.overridden ? 'yml · overridden' : 'application.yml', '#6A6D75', '#EFEDE6')}
                </div>
                <div style="min-width:0">
                  <div class="hscroll" style=${`font:11.5px ${MONO};color:#3E4047;white-space:nowrap`}>${r.base}</div>
                  ${r.db && r.base !== resolved && html`<div class="hscroll" style=${`font:11px ${MONO};color:oklch(0.5 0.12 160);white-space:nowrap`}>→ ${resolved || '(empty)'}</div>`}
                </div>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>${r.connect == null || r.connect === '' ? 'default' : r.connect} / ${r.read == null || r.read === '' ? 'default' : r.read}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${r.codec || 'JSON'}</span>
                <span>${r.db ? (/^https:/i.test(resolved) ? chipS(r.tls, r.tls === 'INSECURE' ? 'oklch(0.48 0.17 25)' : 'oklch(0.4 0.12 155)', r.tls === 'INSECURE' ? 'oklch(0.95 0.04 25)' : 'oklch(0.94 0.05 155)') : chipS('HTTP', '#6A6D75', '#EFEDE6')) : ''}</span>
                <span class="hscroll" style=${`font:11px ${MONO};color:#6A6D75;white-space:nowrap`}>${r.headers.length ? r.headers.join(', ') : '—'}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>${used(r.code)} step${used(r.code) === 1 ? '' : 's'}</span>
                <span onClick=${e => e.stopPropagation()}>${r.db ? toggle(t.enabled !== false, () => T(i, x => { x.enabled = x.enabled === false; }), 34, 20) : ''}</span>
              </div>
              ${open && html`
              <div style="padding:16px 18px 18px;border-bottom:1px solid #E4E1D8;background:#FAF9F6;display:flex;flex-direction:column;gap:12px;min-width:940px">
                <label style="display:flex;flex-direction:column;gap:5px;max-width:420px">${label10('CODE')}
                  <input class="inp" value=${t.code} onInput=${e => { const v = val(e).toUpperCase().replace(/[^A-Z0-9_]/g, '_'); T(i, (x, cfg) => { cfg.flows.forEach(f2 => f2.steps.forEach(st => { if (st.target === x.code) st.target = v; })); x.code = v; }); this.setState({ tgtOpen: v }); }} style=${inputStyle(32, 12.5)}/>
                  <span style="font-size:11px;color:#9A9CA2">Renaming updates the steps that call it.</span>
                </label>
                <label style="display:flex;flex-direction:column;gap:5px">
                  ${label10('BASE_URL')}
                  <input class="inp" value=${t.base} onInput=${e => { const v = val(e); T(i, x => { x.base = v; }); }} placeholder="http://10.20.30.40:9080" style=${inputStyle()}/>
                  <span style=${`font:11px ${MONO};color:${errs.some(m => /base_url/.test(m)) ? 'oklch(0.5 0.18 25)' : 'oklch(0.5 0.12 160)'};word-break:break-all`}>→ ${resolved || '(empty)'}</span>
                </label>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <label style="display:flex;flex-direction:column;gap:5px">${label10('CONNECT_TIMEOUT_MS')}<input class="inp" value=${t.connect} placeholder="3000" onInput=${e => { const v = val(e).replace(/\D/g, ''); T(i, x => { x.connect = v; }); }} style=${inputStyle(30)}/></label>
                  <label style="display:flex;flex-direction:column;gap:5px">${label10('READ_TIMEOUT_MS')}<input class="inp" value=${t.read} placeholder=${String(cat.defaultStepTimeoutMs)} onInput=${e => { const v = val(e).replace(/\D/g, ''); T(i, x => { x.read = v; }); }} style=${inputStyle(30)}/></label>
                </div>
                <label style="display:flex;flex-direction:column;gap:5px">${label10('BODY_CODEC')}
                  <select class="inp" value=${t.bodyCodec} onChange=${e => { const v = val(e); T(i, x => { x.bodyCodec = v; }); }} style=${inputStyle(30)}>
                    <option value="">— JSON (default)</option>
                    ${cat.bodyCodecs.map(c => html`<option value=${c}>${c}</option>`)}
                  </select>
                </label>
                ${this.renderTls(t, i, resolved)}
                <div style="padding-top:10px;border-top:1px solid #EFEDE6;display:flex;flex-direction:column;gap:6px">
                  ${label10('FIXED HEADERS · gw_target_system_header')}
                  ${t.headers.map((h, j) => html`
                    <div style="display:flex;gap:6px;align-items:center">
                      <input class="inp" value=${h.n} onInput=${e => { const v = val(e); T(i, x => { x.headers[j].n = v; }); }} placeholder="X-Api-Key" style=${inputStyle(28, 11.5) + ';width:40%'}/>
                      <input class="inp" value=${h.v} onInput=${e => { const v = val(e); T(i, x => { x.headers[j].v = v; }); }} placeholder="\${API_KEY}" style=${inputStyle(28, 11.5) + ';flex:1'}/>
                      <button class="del" onClick=${() => this.ask(`Delete header ${h.n || '(unnamed)'}?`, `Target system ${t.code} stops sending this fixed header (gw_target_system_header). Nothing changes in the database until Save & reload.`, () => T(i, x => { x.headers.splice(j, 1); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px;padding:0 4px">×</button>
                    </div>`)}
                  <button class="ro-hide" onClick=${() => T(i, x => { x.headers.push({ n: '', v: '' }); })} style="align-self:flex-start;border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Header</button>
                </div>
                ${errList(errs)}
                <div style="display:flex;justify-content:flex-end">
                  <button class="del" onClick=${() => { const n = s.cfg.flows.reduce((a, fl) => a + fl.steps.filter(x => x.target === t.code).length, 0); this.ask(`Delete target system ${t.code || '(unnamed)'}?`, `Removes it with its ${t.headers.length} fixed header(s).` + (n ? ` ${n} step(s) still call it: the save will be rejected until they point elsewhere (unless application.yml also defines it).` : '') + ` Nothing changes in the database until Save & reload.`, () => this.mutCfg(cfg => { cfg.targets.splice(i, 1); })); }} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:12px;padding:2px 0">Delete target</button>
                </div>
              </div>`}`;
            })}
          </div>
        </div>
      </div>`;
  }

  /** TLS of one target: HTTP/HTTPS from the resolved URL, the mode, and for CUSTOM the trust / key stores. */
  renderTls(t, i, resolved) {
    const tls = t.tls || TLS0; const https = /^https:/i.test(resolved);
    const T = fn => this.mutCfg(cfg => { const x = cfg.targets[i]; x.tls = { ...TLS0, ...(x.tls || {}) }; fn(x.tls); });
    const val = e => e.currentTarget.value;
    const badge = https ? html`<span style=${`font:600 10px ${MONO};color:oklch(0.4 0.12 155);background:oklch(0.94 0.05 155);padding:2px 6px;border-radius:4px`}>HTTPS</span>`
      : html`<span style=${`font:600 10px ${MONO};color:#6A6D75;background:#EFEDE6;padding:2px 6px;border-radius:4px`}>HTTP</span>`;
    const store = (label, key, pwKey, ph, hint) => html`
      <label style="display:flex;flex-direction:column;gap:5px">${label10(label)}
        <textarea class="inp" spellcheck="false" rows=${tls[key].includes('-----BEGIN') ? 5 : 1} value=${tls[key]} placeholder=${ph} onInput=${e => { const v = val(e); T(x => { x[key] = v; }); }} style=${`border:1px solid #E4E1D8;border-radius:6px;padding:6px 9px;font:11.5px/1.45 ${MONO};background:#FAF9F6;resize:vertical;width:100%`}></textarea>
        <input class="inp" type="password" autocomplete="new-password" value=${tls[pwKey]} placeholder="password (PKCS12/JKS or encrypted key), e.g. \${TLS_PASSWORD}" onInput=${e => { const v = val(e); T(x => { x[pwKey] = v; }); }} style=${inputStyle(28, 11.5)}/>
        <span style="font-size:11px;color:#9A9CA2;line-height:1.4">${hint}</span>
      </label>`;
    return html`
      <div style="padding-top:10px;border-top:1px solid #EFEDE6;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;align-items:center;gap:8px">${label10('TLS · gw_target_system.tls_*')}<span style="flex:1"></span>${badge}</div>
        <select class="inp" value=${tls.mode} onChange=${e => { const v = val(e); T(x => { x.mode = v; }); }} style=${inputStyle(30)}>
          <option value="VERIFY">VERIFY · trusted CAs + host name check (default)</option>
          <option value="INSECURE">INSECURE · skip certificate checks (dev/test only)</option>
          <option value="CUSTOM">CUSTOM · own trust store and/or client key (mTLS)</option>
        </select>
        ${!https && tls.mode !== 'VERIFY' && html`<span style="font-size:11.5px;color:#7A5B12">The base URL is http://, so TLS settings are ignored until it is https://.</span>`}
        ${tls.mode === 'INSECURE' && html`<span style="font-size:11.5px;line-height:1.4;color:oklch(0.48 0.17 25)">Certificates and host names are not verified: anyone in the network path can read and change the traffic. Use only against dev/test systems.</span>`}
        ${tls.mode === 'CUSTOM' && html`
          ${store('TRUST STORE (server CA / self-signed cert)', 'trust', 'trustPw', '/etc/gateway/tls/core-ca.pem  or  \${CORE_CA_PEM}', 'Replaces the JVM CAs for this target. PEM text, or a path to .pem/.crt, .p12/.pfx or .jks. Empty = JVM CAs.')}
          ${store('KEY STORE (client certificate, mutual TLS)', 'key', 'keyPw', '/etc/gateway/tls/gateway-client.p12  or  \${CORE_CLIENT_PEM}', 'Presented to the server. PEM with certificate chain + private key, or .p12/.pfx/.jks. Empty = no client certificate.')}
          <span style="font-size:11px;color:#9A9CA2;line-height:1.4">Keep keys and passwords out of the database: use a file path on the gateway server or a \${ENV_VAR} placeholder. Files are re-read on every Save & reload.</span>`}
      </div>`;
  }

  // ---------- lookups ----------
  renderLookups() {
    const s = this.state; const L = s.cfg.lookups;
    const val = e => e.currentTarget.value;
    const usedBy = code => s.cfg.flows.reduce((a, x) => a + [...x.response, ...x.steps.flatMap(y => y.rules), ...(x.responses || []).flatMap(y => y.rules)].filter(r => r.lookup === code).length, 0);
    const handlers = code => s.catalog.errorHandlers.filter(h => h.lookupCode === code).map(h => h.name);
    const upd = (code, fn) => this.mutCfg(cfg => fn(cfg.lookups[code], cfg));
    const newLookup = () => { let k = 1; while (L['NEW_LOOKUP_' + k]) k++; const code = 'NEW_LOOKUP_' + k;
      this.mutCfg(cfg => { cfg.lookups[code] = [{ src: '', tgt: '' }]; }); this.setState({ lkOpen: code, lkQ: '' }); };
    const rename = (code, v) => this.mutCfg(cfg => {
      if (!v || (v !== code && cfg.lookups[v])) return;
      const nl = {}; Object.keys(cfg.lookups).forEach(k => { nl[k === code ? v : k] = cfg.lookups[k]; }); cfg.lookups = nl;
      cfg.flows.forEach(f2 => [...f2.response, ...f2.steps.flatMap(st => st.rules), ...(f2.responses || []).flatMap(y => y.rules)].forEach(r => { if (r.lookup === code) r.lookup = v; }));
      setTimeout(() => this.setState({ lkOpen: v }), 0);
    });
    const q = (s.lkQ || '').trim().toLowerCase();
    const has = v => String(v == null ? '' : v).toLowerCase().includes(q);
    const hitEntry = r => !!q && (has(r.src) || has(r.tgt));
    const codes = Object.keys(L).filter(code => !q || has(code) || L[code].some(hitEntry) || handlers(code).some(has));
    const total = Object.keys(L).length;
    const grid = 'display:grid;grid-template-columns:minmax(0,1.3fr) 70px minmax(0,2.6fr) minmax(0,1fr) minmax(0,1.3fr);gap:12px;align-items:center';
    const cols = 'display:grid;grid-template-columns:96px 14px 1fr 22px;gap:6px';
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1180px;margin:0 auto">
          ${pageHead('Lookups', html`Code translation tables used by mapping rules and error handlers. ${mono('*')} is the fallback. Targets are parsed as JSON when valid, otherwise used as text. ${mono('gw_lookup_entry')}`, '+ New lookup', newLookup)}
          <div style="margin-top:18px;display:flex;align-items:center;gap:10px">
            <input id="list-search" class="inp ro-ok" value=${s.lkQ || ''} onInput=${e => this.setState({ lkQ: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ lkQ: '' }); }}
              placeholder="Search a lookup code, or any source or target value…  ( / )" style=${inputStyle(34, 12.5) + ';max-width:440px'}/>
            <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${q ? codes.length + ' of ' + total : total} lookup${total === 1 ? '' : 's'}</span>
          </div>
          <div style="margin-top:12px;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:auto">
            <div style=${`${grid};min-width:860px;padding:10px 16px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2;border-bottom:1px solid #EFEDE6`}>
              <span>CODE</span><span>ENTRIES</span><span>VALUES</span><span>FALLBACK *</span><span>USED BY</span>
            </div>
            ${codes.length === 0 && html`<div style="padding:22px 16px;color:#6A6D75;font-size:12.5px">${q ? html`Nothing matches “${s.lkQ}”.` : 'No lookups yet.'}</div>`}
            ${codes.map(code => {
              const rows = L[code]; const errs = s.problems.filter(m => m.includes(`lookup '${code}'`));
              const dupe = v => rows.filter(r => r.src === v).length > 1; const hs = handlers(code);
              const open = s.lkOpen === code; const star = rows.find(r => r.src === '*');
              const shown = rows.filter(r => r.src !== '*'); const hits = q ? shown.filter(hitEntry) : [];
              const preview = (hits.length ? hits : shown).slice(0, 4).map(r => r.src + ' → ' + r.tgt).join(', ') + ((hits.length ? hits : shown).length > 4 ? ', …' : '');
              const n = usedBy(code);
              return html`
              <div class="row" onClick=${() => this.setState({ lkOpen: open ? null : code })} style=${`${grid};min-width:860px;padding:11px 16px;border-bottom:1px solid #F3F1EC;cursor:pointer;background:${open ? '#FAF9F6' : ''}`}>
                <div style="display:flex;align-items:center;gap:7px;min-width:0">
                  <span style=${`font:600 12.5px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${code}</span>
                  ${errs.length > 0 && html`<span title=${errs.join('\n')} style=${`flex:none;min-width:16px;height:16px;border-radius:8px;padding:0 4px;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>${errs.length}</span>`}
                </div>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>${rows.length}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:${hits.length ? '#17181C' : '#3E4047'};white-space:nowrap`}>${preview || '—'}${hits.length ? html` <span style=${`color:#9A9CA2`}>(${hits.length} match${hits.length === 1 ? '' : 'es'})</span>` : ''}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:#6A6D75;white-space:nowrap`}>${star ? star.tgt : '—'}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:#6A6D75;white-space:nowrap`}>${n} rule${n === 1 ? '' : 's'}${hs.length ? ' · ' + hs.join(', ') : ''}</span>
              </div>
              ${open && html`
              <div style="padding:14px 18px 16px;border-bottom:1px solid #E4E1D8;background:#FAF9F6;display:flex;flex-direction:column;gap:10px;min-width:860px">
                <label style="display:flex;flex-direction:column;gap:5px;max-width:420px">${label10('CODE')}
                  <input class="inp" value=${code} onChange=${e => rename(code, val(e).toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} title="Rename (applies when the field loses focus)" style=${inputStyle(32, 12.5)}/>
                  <span style="font-size:11px;color:#9A9CA2">Renaming updates the rules that use it (applies when the field loses focus).</span>
                </label>
                <div style="max-width:720px;display:flex;flex-direction:column;gap:10px">
                <div style=${`${cols};font:10px ${MONO};letter-spacing:.06em;color:#9A9CA2`}><span>SOURCE_VALUE</span><span></span><span>TARGET_VALUE</span><span></span></div>
                <div style="display:flex;flex-direction:column;gap:5px">
                  ${rows.map((r, j) => html`
                    <div style=${`${cols};align-items:center`}>
                      <input class="inp" data-hit=${hitEntry(r) ? '1' : ''} value=${r.src} onInput=${e => { const v = val(e); upd(code, x => { x[j].src = v; }); }} style=${inputStyle(28, 11.5) + `;border-color:${!r.src || dupe(r.src) ? 'oklch(0.75 0.12 25)' : '#E4E1D8'}` + (hitEntry(r) ? ';background:oklch(0.96 0.06 95)' : '')}/>
                      <span style="color:#ADA99E;text-align:center">→</span>
                      <input class="inp" value=${r.tgt} onInput=${e => { const v = val(e); upd(code, x => { x[j].tgt = v; }); }} style=${inputStyle(28, 11.5)}/>
                      <button class="del" onClick=${() => this.ask(`Delete entry ${r.src || '(empty)'} → ${r.tgt || '(empty)'}?`, `Removes this row from lookup ${code}. Nothing changes in the database until Save & reload.`, () => upd(code, x => { x.splice(j, 1); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px;padding:0">×</button>
                    </div>`)}
                </div>
                <div style="display:flex;gap:6px">
                  <button class="ro-hide" onClick=${() => upd(code, x => { const star = x.findIndex(r => r.src === '*'); const row = { src: '', tgt: '' }; if (star >= 0) x.splice(star, 0, row); else x.push(row); })} style="border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Row</button>
                  ${!rows.some(r => r.src === '*') && html`<button class="ro-hide" onClick=${() => upd(code, x => { x.push({ src: '*', tgt: 'UNKNOWN' }); })} style="border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Fallback *</button>`}
                  <span style="flex:1"></span>
                  <button class="del" onClick=${() => this.ask(`Delete lookup ${code}?`, `Removes all ${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}.` + (usedBy(code) ? ` ${usedBy(code)} mapping rule(s) still use it: the save will be rejected until they no longer do.` : '') + ` Nothing changes in the database until Save & reload.`, () => this.mutCfg(cfg => { delete cfg.lookups[code]; }))} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:12px">Delete lookup</button>
                </div>
                </div>
                ${errList(errs)}
              </div>`}`;
            })}
          </div>
        </div>
      </div>`;
  }

  // ---------- audit trail ----------
  auditState() { return this.state.audit || { filters: { flow: '', status: '', q: '', from: '', to: '' }, page: 1, data: null, sel: null, detail: null, auto: false, wide: readPref('audit.wide') === '1' }; }
  /** Collapses the call list so the selected call's detail gets the whole width (remembered in this browser). */
  setAuditWide(on) { writePref('audit.wide', on ? '1' : '0'); this.setAudit(x => { x.wide = on; }); }
  setAudit(fn, then) { this.setState(s => { const a = clone(this.auditState()); fn(a); return { audit: a }; }, then); }
  openAudit(filters) {
    this.setState(st => ({ screen: 'audit', audit: { ...this.auditState(), filters: { flow: '', status: '', q: '', from: '', to: '', ...filters }, page: 1, sel: null, detail: null } }), () => this.loadAudit());
  }

  async loadAudit() {
    const a = this.auditState();
    if (!this.state.auditStatus) {
      try { const st = await this.api('GET', 'audit/status'); if (st.status === 200) this.setState({ auditStatus: st.json }); } catch (e) { /* api() */ }
    }
    const qs = Object.entries({ ...a.filters, page: a.page, size: 50 }).filter(([, v]) => v !== '' && v != null).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
    this.setAudit(x => { x.loading = true; });
    try {
      const r = await this.api('GET', 'audit?' + qs);
      this.setAudit(x => { x.loading = false; x.error = r.status === 200 ? '' : (r.json.errors || ['HTTP ' + r.status]).join('; '); if (r.status === 200) x.data = r.json; });
    } catch (e) { /* api() */ }
    clearTimeout(this.timers.audit);
    if (this.auditState().auto && this.state.screen === 'audit') this.timers.audit = setTimeout(() => { if (this.state.screen === 'audit') this.loadAudit(); }, 5000);
  }

  /** One transaction by its row id: a flow calling the gateway's own flows records several under one correlation ID. */
  async openAuditDetail(correlationId, id) {
    this.setAudit(x => { x.sel = id; x.detail = null; x.detailError = ''; });
    try {
      const r = await this.api('GET', 'audit/' + encodeURIComponent(correlationId) + '?id=' + encodeURIComponent(id));
      this.setAudit(x => { if (x.sel !== id) return; if (r.status === 200) x.detail = r.json; else x.detailError = (r.json.errors || ['HTTP ' + r.status]).join('; '); });
    } catch (e) { /* api() */ }
  }

  renderAudit() {
    const s = this.state; const a = this.auditState(); const st = s.auditStatus || {};
    const F = (k, v) => this.setAudit(x => { x.filters[k] = v; x.page = 1; }, () => { clearTimeout(this.timers.auditq); this.timers.auditq = setTimeout(() => this.loadAudit(), k === 'q' ? 400 : 0); });
    const statusChip = code => {
      const c = code == null ? ['#6A6D75', '#EFEDE6'] : code < 300 ? ['oklch(0.4 0.12 155)', 'oklch(0.94 0.05 155)'] : code < 500 ? ['#7A5B12', '#F6EDD5'] : ['oklch(0.45 0.17 25)', 'oklch(0.94 0.04 25)'];
      return html`<span style=${`font:600 10.5px ${MONO};color:${c[0]};background:${c[1]};padding:2px 6px;border-radius:4px;flex:none`}>${code == null ? '—' : code}</span>`;
    };
    const outcomeChip = o => {
      const c = o === 'SUCCESS' ? ['oklch(0.4 0.12 155)', 'oklch(0.94 0.05 155)'] : o === 'SKIPPED' ? ['#6A6D75', '#EFEDE6'] : ['oklch(0.45 0.17 25)', 'oklch(0.94 0.04 25)'];
      return html`<span style=${`font:600 10px ${MONO};color:${c[0]};background:${c[1]};padding:2px 6px;border-radius:4px`}>${o || '—'}</span>`;
    };
    // a text body (XML / SOAP sent or received) is stored as a JSON string: show the text itself, XML indented
    const prettyText = v => { if (v == null || v === '') return null; try { const j = JSON.parse(v); return typeof j === 'string' ? prettyXml(j) : pretty(j); } catch (e) { return String(v); } };
    const block = (title, text, hint) => html`
      <div style="min-width:0;display:flex;flex-direction:column;gap:4px">
        <div style=${`font:600 10px ${MONO};letter-spacing:.06em;color:#6A6D75;text-transform:uppercase`}>${title}</div>
        ${text != null ? html`<pre class="code-dark" style=${`margin:0;padding:9px 11px;background:#22242A;color:#E9E7E1;border-radius:7px;font:11px/1.5 ${MONO};white-space:pre-wrap;word-break:break-all;max-height:300px;overflow:auto`}>${hl(text, 'auto')}</pre>`
          : html`<div style="font-size:11.5px;color:#9A9CA2;padding:6px 0">${hint || 'No payload.'}</div>`}
      </div>`;
    const noPayload = st.storePayloads === false ? 'Not stored (gateway.audit.store-payloads=false).' : 'No body.';
    /** Headers stored as a JSON object: name / value rows, names sorted; masked values stay masked. */
    const headersBlock = (title, raw, hint) => {
      let h = null; try { h = raw ? JSON.parse(raw) : null; } catch (e) { h = null; }
      const names = h ? Object.keys(h).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })) : [];
      return html`
        <div style="min-width:0;display:flex;flex-direction:column;gap:4px">
          <div style=${`font:600 10px ${MONO};letter-spacing:.06em;color:#6A6D75;text-transform:uppercase`}>${title}${names.length ? html` <span style="color:#9A9CA2;font-weight:400">· ${names.length}</span>` : ''}</div>
          ${names.length ? html`<div style=${`display:grid;grid-template-columns:minmax(90px,max-content) minmax(0,1fr);gap:2px 12px;padding:7px 10px;background:#F4F3EF;border-radius:7px;font:11px/1.5 ${MONO}`}>
            ${names.map(n => html`<span style="color:#3E4047;font-weight:600;white-space:nowrap">${n}</span><span style=${`color:${h[n] === '****' ? '#9A9CA2' : '#17181C'};word-break:break-all`}>${h[n]}</span>`)}
          </div>` : html`<div style="font-size:11.5px;color:#9A9CA2;padding:2px 0">${raw === undefined || raw === null ? (st.storePayloads === false ? 'Not stored (gateway.audit.store-payloads=false).' : hint || 'Not recorded (calls from before headers were audited).') : 'None.'}</div>`}
        </div>`;
    };
    const flows = s.cfg.flows.map(f => f.code).sort();
    const d = a.detail; const tx = d && d.transaction;
    const sel = 'height:32px;border:1px solid #E4E1D8;border-radius:6px;padding:0 8px;background:#fff;font-size:12.5px';
    const rows = a.data ? a.data.content : [];
    return html`
      <div style="flex:1;min-height:0;display:flex;flex-direction:column;padding:20px 24px 0;gap:12px">
        <div style="display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap">
          <div style="flex:1;min-width:320px">
            <div style="font-size:22px;font-weight:600;letter-spacing:-0.02em">Audit trail</div>
            <div style="margin-top:4px;font-size:12.5px;color:#6A6D75;line-height:1.45">Every call through the gateway, newest first. Open one to check your flow end to end: what the client sent, what each step sent downstream <b>after mapping</b>, what came back, what the client got, and the log lines of that correlation ID. ${mono('gw_audit_transaction')} · ${mono('gw_audit_step')}</div>
          </div>
        </div>
        ${st.auditEnabled === false && html`<div style="padding:9px 12px;border:1px solid oklch(0.85 0.08 75);background:oklch(0.97 0.03 85);border-radius:8px;font-size:12px;color:oklch(0.42 0.1 70)">gateway.audit.enabled is false: only flows with audit_mode ON are recorded. Set GATEWAY_AUDIT_ENABLED=true (or a flow's audit_mode to ON) to see calls here.</div>`}
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select value=${a.filters.flow} onChange=${e => F('flow', e.currentTarget.value)} class="ro-ok" style=${sel}><option value="">All flows</option>${flows.map(c => html`<option value=${c}>${c}</option>`)}</select>
          <select value=${a.filters.status} onChange=${e => F('status', e.currentTarget.value)} class="ro-ok" style=${sel}>
            <option value="">Any status</option><option value="2xx">2xx success</option><option value="4xx">4xx client error</option><option value="5xx">5xx server error</option><option value="errors">All errors</option>
          </select>
          <input class="inp ro-ok" value=${a.filters.q} onInput=${e => F('q', e.currentTarget.value)} placeholder="correlation ID, path or error code" style=${sel + ';width:260px;font-family:' + MONO + ';font-size:12px'}/>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:#6A6D75">from<input type="datetime-local" class="ro-ok" value=${a.filters.from} onChange=${e => F('from', e.currentTarget.value)} style=${sel}/></label>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:#6A6D75">to<input type="datetime-local" class="ro-ok" value=${a.filters.to} onChange=${e => F('to', e.currentTarget.value)} style=${sel}/></label>
          <button class="btn-line" onClick=${() => this.loadAudit()} style="height:32px;border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:0 12px;cursor:pointer;font-size:12.5px;font-weight:500">${a.loading ? 'Loading…' : 'Refresh'}</button>
          <label style="display:flex;align-items:center;gap:5px;font-size:12px;color:#6A6D75"><input type="checkbox" class="ro-ok" checked=${a.auto} onChange=${e => { const v = e.currentTarget.checked; this.setAudit(x => { x.auto = v; }, () => this.loadAudit()); }}/>auto-refresh 5s</label>
          <span style="display:flex;align-items:center;gap:6px;font-size:12px;color:#6A6D75">${toggle(!!a.wide, () => this.setAuditWide(!a.wide), 30, 18, 'ro-ok', a.wide ? 'Show the call list' : 'Hide the call list: the detail gets the whole width')}<span onClick=${() => this.setAuditWide(!a.wide)} style="cursor:pointer">wide detail</span></span>
          <span style="flex:1"></span>
          ${a.data && html`<span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${a.data.totalElements} call${a.data.totalElements === 1 ? '' : 's'}${st.zone ? ' · times in ' + st.zone : ''}</span>`}
        </div>
        ${a.error && html`<div style="font-size:12px;color:oklch(0.5 0.18 25)">${a.error}</div>`}

        <div style=${`flex:1;min-height:0;display:grid;grid-template-columns:${a.wide ? '40px minmax(0,1fr)' : 'minmax(0,1fr) minmax(0,1.15fr)'};gap:14px;padding-bottom:16px`}>
          ${a.wide && html`
          <button class="btn-line" onClick=${() => this.setAuditWide(false)} title="Show the call list" style="min-height:0;display:flex;flex-direction:column;align-items:center;gap:10px;padding:10px 0;background:#fff;border:1px solid #E4E1D8;border-radius:10px;cursor:pointer;color:#3E4047">
            <span style="font-size:14px;line-height:1">»</span>
            <span style=${`writing-mode:vertical-rl;font:600 11px ${MONO};letter-spacing:.06em;color:#6A6D75`}>CALLS${a.data ? ' · ' + a.data.totalElements : ''}</span>
          </button>`}
          <div style=${`min-height:0;display:${a.wide ? 'none' : 'flex'};flex-direction:column;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:hidden`}>
            <div style="flex:1;min-height:0;overflow:auto">
              ${a.data && rows.length === 0 && html`<div style="padding:24px;text-align:center;color:#6A6D75;font-size:12.5px">No calls match. Call an endpoint (e.g. ${mono('make demo')} or the Tests tab of a flow), then Refresh.</div>`}
              ${rows.map(r => { const on = a.sel === r.id; return html`
                <div class="row" onClick=${() => this.openAuditDetail(r.correlation_id, r.id)} style=${`display:flex;flex-direction:column;gap:4px;padding:9px 12px;border-bottom:1px solid #F3F1EC;cursor:pointer;background:${on ? 'oklch(0.97 0.03 50)' : ''};box-shadow:${on ? 'inset 3px 0 0 ' + C.call : 'none'}`}>
                  <div style="display:flex;align-items:center;gap:8px;min-width:0">
                    ${statusChip(r.client_status)}
                    <span style=${`font:600 10px ${MONO};color:#fff;background:${MC[r.http_method] || '#555'};padding:2px 5px;border-radius:4px;flex:none`}>${r.http_method}</span>
                    <span class="hscroll" style=${`font:12px ${MONO};flex:1;min-width:0`}>${r.path}</span>
                    <span style=${`font:11px ${MONO};color:#9A9CA2;flex:none`}>${r.duration_ms} ms</span>
                  </div>
                  <div style=${`display:flex;gap:10px;font:11px ${MONO};color:#6A6D75;min-width:0`}>
                    <span style="flex:none">${r.started_at}</span>
                    <span style="flex:none;color:#3E4047">${r.flow_code || '(no flow)'}</span>
                    ${r.error_code && html`<span style="flex:none;color:oklch(0.5 0.17 25)">${r.error_code}</span>`}
                    <span class="hscroll" style="flex:1;min-width:0;text-align:right;color:#9A9CA2">${r.correlation_id}</span>
                  </div>
                </div>`; })}
            </div>
            ${a.data && a.data.totalPages > 1 && html`
              <div style="display:flex;align-items:center;gap:8px;padding:8px 12px;border-top:1px solid #EFEDE6;font-size:12px">
                <button class="btn-line" disabled=${a.page <= 1} onClick=${() => this.setAudit(x => { x.page--; }, () => this.loadAudit())} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer">← Newer</button>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>page ${a.page} of ${a.data.totalPages}</span>
                <button class="btn-line" disabled=${a.page >= a.data.totalPages} onClick=${() => this.setAudit(x => { x.page++; }, () => this.loadAudit())} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer">Older →</button>
              </div>`}
          </div>

          <div style="min-height:0;overflow:auto;background:#fff;border:1px solid #E4E1D8;border-radius:10px">
            ${!a.sel && html`<div style="padding:28px;text-align:center;color:#6A6D75;font-size:12.5px;line-height:1.5">Select a call to see its timeline: client request → each step's request (after mapping) and downstream response → client response, plus its logs.</div>`}
            ${a.sel && !d && html`<div style="padding:24px;color:${a.detailError ? 'oklch(0.5 0.18 25)' : '#9A9CA2'};font-size:12.5px">${a.detailError || 'Loading…'}</div>`}
            ${tx && html`
              <div style="padding:14px 16px;display:flex;flex-direction:column;gap:14px">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  ${statusChip(tx.client_status)}
                  <span style=${`font:600 10px ${MONO};color:#fff;background:${MC[tx.http_method] || '#555'};padding:2px 5px;border-radius:4px`}>${tx.http_method}</span>
                  <span style=${`font:600 13px ${MONO}`}>${s.catalog.apiBasePath}${tx.path}</span>
                  <span style="flex:1"></span>
                  <button class="btn-line" onClick=${() => this.setAuditWide(!a.wide)} title=${a.wide ? 'Show the call list again' : 'Hide the call list: this detail gets the whole width'} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px">${a.wide ? '« Show list' : 'Expand »'}</button>
                  ${tx.flow_code && s.cfg.flows.some(f => f.code === tx.flow_code) && html`<button class="btn-line" onClick=${() => { const i = s.cfg.flows.findIndex(f => f.code === tx.flow_code); this.setState({ screen: 'flow', cur: i, tab: 'pipeline', sel: { kind: 'flow' }, scope: 'resp', preview: null }, () => this.changed()); }} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px">Open flow ${tx.flow_code} →</button>`}
                </div>
                <div style=${`display:grid;grid-template-columns:auto 1fr;gap:3px 14px;font:11.5px ${MONO}`}>
                  <span style="color:#9A9CA2">correlation</span><span class="hscroll">${tx.correlation_id} <button class="btn-line" onClick=${() => { try { navigator.clipboard.writeText(tx.correlation_id); } catch (e) { /* no clipboard */ } }} style="margin-left:6px;border:1px solid #E4E1D8;background:#fff;border-radius:4px;padding:0 6px;cursor:pointer;font-size:10.5px">copy</button></span>
                  <span style="color:#9A9CA2">flow</span><span>${tx.flow_code || '(no flow matched)'}</span>
                  <span style="color:#9A9CA2">started</span><span>${tx.started_at} · ${tx.duration_ms} ms</span>
                  ${(tx.error_type || tx.error_code) && html`<span style="color:#9A9CA2">error</span><span style="color:oklch(0.5 0.17 25)">${[tx.error_type, tx.error_code].filter(Boolean).join(' · ')}</span>`}
                </div>
                ${d.related && d.related.length > 1 && html`
                  <div style="display:flex;flex-direction:column;gap:4px">
                    <div style=${`font:600 10px ${MONO};letter-spacing:.06em;color:#6A6D75;text-transform:uppercase`}>${d.related.length} calls share this correlation ID <span style="color:#9A9CA2;font-weight:400;text-transform:none;letter-spacing:0">· a flow calling the gateway's own flows · in start order</span></div>
                    <div style="border:1px solid #E4E1D8;border-radius:7px;overflow:hidden">
                      ${d.related.map((r, i) => { const on = r.id === tx.id; return html`
                        <div class="row" onClick=${() => { if (!on) this.openAuditDetail(r.correlation_id, r.id); }} style=${`display:flex;align-items:center;gap:8px;padding:5px 9px;font:11px ${MONO};cursor:${on ? 'default' : 'pointer'};border-top:${i ? '1px solid #F3F1EC' : '0'};background:${on ? 'oklch(0.97 0.03 50)' : ''};box-shadow:${on ? 'inset 3px 0 0 ' + C.call : 'none'}`}>
                          <span style="color:#9A9CA2;flex:none">${i + 1}</span>
                          ${statusChip(r.client_status)}
                          <span style=${`font:600 10px ${MONO};color:#fff;background:${MC[r.http_method] || '#555'};padding:2px 5px;border-radius:4px;flex:none`}>${r.http_method}</span>
                          <span class="hscroll" style="flex:1;min-width:0">${r.path}</span>
                          <span style="flex:none;color:#3E4047">${r.flow_code || '(no flow)'}</span>
                          <span style="flex:none;color:#9A9CA2">${r.started_at} · ${r.duration_ms} ms</span>
                        </div>`; })}
                    </div>
                  </div>`}

                <div style="display:flex;flex-direction:column;gap:12px;border-left:2px solid #E4E1D8;padding-left:14px;margin-left:4px">
                  <div style="display:flex;flex-direction:column;gap:6px">
                    <div style="font-weight:600;font-size:13px">1 · Client → gateway</div>
                    ${headersBlock('Request headers', tx.request_headers)}
                    ${block('Request body', prettyText(tx.request_payload), noPayload)}
                  </div>
                  ${d.steps.length === 0 && html`<div style="font-size:12px;color:#9A9CA2">No downstream step ran (stopped before the first call, or the flow has no steps).</div>`}
                  ${d.steps.map((x, i) => html`
                    <div style="display:flex;flex-direction:column;gap:6px">
                      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                        <span style="font-weight:600;font-size:13px">${i + 2} · Step ${x.step_name}</span>
                        ${outcomeChip(x.outcome)} ${x.http_status != null && statusChip(x.http_status)}
                        <span style=${`font:11px ${MONO};color:#9A9CA2`}>${x.target_system} · ${x.duration_ms == null ? '' : x.duration_ms + ' ms'}</span>
                      </div>
                      ${x.error_message && html`<div style=${`font:11.5px/1.45 ${MONO};color:oklch(0.5 0.17 25);background:oklch(0.97 0.02 25);border:1px solid oklch(0.9 0.05 25);border-radius:6px;padding:6px 9px;white-space:pre-wrap;word-break:break-word`}>${x.error_message}</div>`}
                      ${x.url && html`<div class="hscroll" style=${`font:11.5px ${MONO};color:#3E4047`}><span style=${`font:600 10px ${MONO};color:#fff;background:${MC[x.http_method] || '#555'};padding:1px 5px;border-radius:4px;margin-right:6px`}>${x.http_method}</span>${x.url}</div>`}
                      <div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px">
                        ${x.url && (x.request_headers || x.http_status != null) ? headersBlock('Sent headers', x.request_headers) : ''}
                        ${x.url && (x.request_headers || x.http_status != null) ? headersBlock('Received headers', x.response_headers, x.http_status == null ? 'No response.' : '') : ''}
                        ${block('Sent (after mapping)', prettyText(x.request_payload), x.http_method === 'GET' ? 'No body (GET).' : noPayload)}
                        ${block('Received', prettyText(x.response_payload), x.outcome === 'SKIPPED' ? 'Skipped: its condition was false.' : noPayload)}
                      </div>
                    </div>`)}
                  <div style="display:flex;flex-direction:column;gap:6px">
                    <div style="display:flex;align-items:center;gap:8px"><span style="font-weight:600;font-size:13px">${d.steps.length + 2} · Gateway → client</span>${statusChip(tx.client_status)}</div>
                    ${headersBlock('Response headers', tx.response_headers)}
                    ${block('Response body', prettyText(tx.response_payload), noPayload)}
                  </div>
                </div>

                <div style="display:flex;flex-direction:column;gap:6px">
                  <div style="font-weight:600;font-size:13px">Logs</div>
                  ${d.logs.length ? html`<pre class="code-dark" style=${`margin:0;padding:9px 11px;background:#22242A;color:#E9E7E1;border-radius:7px;font:10.5px/1.55 ${MONO};white-space:pre-wrap;word-break:break-all;max-height:320px;overflow:auto`}>${d.logs.map(l => html`<div style=${`color:${/ ERROR /.test(l) ? 'oklch(0.75 0.14 25)' : / WARN /.test(l) ? 'oklch(0.82 0.12 85)' : '#E9E7E1'}`}>${hl(l, 'log')}</div>`)}</pre>`
                    : html`<div style="font-size:11.5px;color:#9A9CA2;line-height:1.45">No log lines kept for this call. Studio keeps recent log lines in memory on this instance only (gateway.studio.log-buffer); for calls from before a restart, or handled by another instance, search the log output for the correlation ID.</div>`}
                </div>
              </div>`}
          </div>
        </div>
      </div>`;
  }

  // ---------- JSON schemas ----------
  // ---------- storages ----------
  renderStorages() {
    const s = this.state; const cat = s.catalog;
    const used = code => s.cfg.flows.reduce((a, x) => a + x.steps.filter(y => y.target === code && !isSql(y)).length, 0);
    const S = (i, fn) => this.mutCfg(cfg => fn(cfg.storages[i], cfg));
    const val = e => e.currentTarget.value;
    const blank = (code, type) => ({ code, type, baseDir: type === 'LOCAL' ? './data/' + code.toLowerCase() : '', bucket: type === 'S3' ? '${' + code + '_BUCKET}' : '', prefix: type === 'S3' ? 'uploads/' : '', region: type === 'S3' ? '${' + code + '_REGION:ap-southeast-1}' : '',
      endpoint: '', pathStyle: false, accessKey: type === 'S3' ? '${' + code + '_ACCESS_KEY:}' : '', secretKey: type === 'S3' ? '${' + code + '_SECRET_KEY:}' : '', allowedTypes: 'image/*,application/pdf', maxSize: '10MB', enabled: true });
    const add = type => this.mutCfg(cfg => { cfg.storages = cfg.storages || []; let k = 1; const base = type === 'S3' ? 'S3_STORAGE_' : 'FILES_'; while (cfg.storages.some(x => x.code === base + k)) k++; cfg.storages.push(blank(base + k, type)); });
    const yml = ((cat.configStorages) || []).filter(y => !(s.cfg.storages || []).some(x => x.code === y.name));
    const checks = s.storageChecks || {};
    const check = async (st, i) => {
      this.setState(x => ({ storageChecks: { ...(x.storageChecks || {}), [i]: { busy: true } } }));
      try { const r = await this.api('POST', 'storages/check', toApi({ ...s.cfg, storages: [st] }).storages[0]); this.setState(x => ({ storageChecks: { ...(x.storageChecks || {}), [i]: r.json } })); } catch (e) { /* unauthorized */ }
    };
    const field = (label, value, onSet, extra = {}) => html`
      <label style="display:flex;flex-direction:column;gap:5px">
        ${label10(label)}
        <input class="inp" value=${value} onInput=${e => onSet(val(e))} placeholder=${extra.placeholder || ''} spellcheck="false" style=${inputStyle()}/>
        ${extra.resolved !== false && /\$\{/.test(value || '') && html`<span style=${`font:11px ${MONO};color:oklch(0.5 0.12 160);word-break:break-all`}>→ ${extra.secret ? 'from the environment' : resolveEnv(value) || '(empty)'}</span>`}
        ${extra.secret && value && !/^\$\{/.test(value) && html`<span style="font-size:11px;color:oklch(0.5 0.17 60)">Stored in the database as plain text: prefer ${mono('${ENV_VAR}')}.</span>`}
        ${extra.hint && html`<span style="font-size:11px;color:#9A9CA2;line-height:1.4">${extra.hint}</span>`}
      </label>`;
    const seg = (i, st) => html`<span style="display:flex;border:1px solid #E4E1D8;border-radius:6px;overflow:hidden">${['LOCAL', 'S3'].map(ty => html`<button class=${st.type === ty ? '' : 'ro-hide'} onClick=${() => S(i, x => { if (x.type !== ty) Object.assign(x, blank(x.code, ty), { code: x.code, enabled: x.enabled, allowedTypes: x.allowedTypes, maxSize: x.maxSize }); })} style=${`border:0;padding:4px 10px;cursor:pointer;font:600 11px ${MONO};background:${st.type === ty ? '#17181C' : '#fff'};color:${st.type === ty ? '#fff' : '#6A6D75'}`}>${ty}</button>`)}</span>`;
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1080px;margin:0 auto">
          <div style="display:flex;align-items:flex-end;gap:16px">
            <div style="flex:1">
              <div style="font-size:22px;font-weight:600;letter-spacing:-0.02em">Storages</div>
              <div style="margin-top:4px;font-size:12.5px;color:#6A6D75;line-height:1.45">Where file storage steps put uploads: a local directory or an S3 bucket (AWS, or S3-compatible such as MinIO via the endpoint). Rows in ${mono('gw_storage')}; a change takes effect on save, no restart. Use ${mono('${ENV:default}')} for buckets and keys: placeholders resolve on the server, so secrets stay out of the database.</div>
            </div>
            <button class="btn-line ro-hide" onClick=${() => add('LOCAL')} style="border:1px solid #E4E1D8;background:#fff;border-radius:7px;padding:9px 14px;cursor:pointer;font-weight:500">+ Local storage</button>
            <button class="btn-dark ro-hide" onClick=${() => add('S3')} style="border:0;background:#17181C;color:#fff;border-radius:7px;padding:9px 14px;cursor:pointer;font-weight:500">+ S3 storage</button>
          </div>
          ${(s.cfg.storages || []).length === 0 && html`<div style="margin-top:20px;padding:22px 16px;background:#fff;border:1px dashed #C9C6BC;border-radius:10px;color:#6A6D75">No storages in the database yet. Add one, or use those of application.yml below.</div>`}
          <div style="margin-top:20px;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(420px,100%),1fr));gap:14px">
            ${(s.cfg.storages || []).map((st, i) => {
              const errs = s.problems.filter(m => m.includes(`storage '${st.code}'`));
              const ck = checks[i];
              return html`
              <div style=${`background:#fff;border:1px solid ${errs.length ? 'oklch(0.85 0.06 25)' : '#E4E1D8'};border-radius:10px;padding:16px;display:flex;flex-direction:column;gap:12px`}>
                <div style="display:flex;align-items:center;gap:10px">
                  <input class="inp inp-ghost" value=${st.code} onInput=${e => { const v = val(e).toUpperCase().replace(/[^A-Z0-9_]/g, '_'); S(i, (x, cfg) => { cfg.flows.forEach(f2 => f2.steps.forEach(y => { if (y.target === x.code && !isSql(y)) y.target = v; })); x.code = v; }); }} title="Code (steps refer to it as their target)" style=${`flex:1;min-width:0;height:32px;border:1px solid transparent;border-radius:6px;padding:0 8px;margin-left:-8px;font:600 13px ${MONO};background:transparent`}/>
                  ${seg(i, st)}
                  <span style=${`font:11px ${MONO};color:#9A9CA2;white-space:nowrap`}>${used(st.code)} steps</span>
                  ${toggle(st.enabled !== false, () => S(i, x => { x.enabled = x.enabled === false; }), 34, 20)}
                </div>
                ${st.type === 'S3' ? html`
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    ${field('BUCKET', st.bucket, v => S(i, x => { x.bucket = v; }), { placeholder: 'my-bucket or ${S3_BUCKET}' })}
                    ${field('KEY_PREFIX', st.prefix, v => S(i, x => { x.prefix = v; }), { placeholder: 'uploads/' })}
                    ${field('REGION', st.region, v => S(i, x => { x.region = v; }), { placeholder: 'ap-southeast-1' })}
                    ${field('ENDPOINT', st.endpoint, v => S(i, x => { x.endpoint = v; }), { placeholder: 'empty = AWS; http://minio:9000', hint: 'Only for S3-compatible servers.' })}
                  </div>
                  <label style="display:flex;align-items:center;gap:8px;font-size:12px">${toggle(!!st.pathStyle, () => S(i, x => { x.pathStyle = !x.pathStyle; }), 30, 18)} Path-style addressing <span style="color:#9A9CA2">(MinIO and most S3-compatible servers)</span></label>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    ${field('ACCESS_KEY', st.accessKey, v => S(i, x => { x.accessKey = v; }), { placeholder: '${S3_ACCESS_KEY}', secret: true, hint: 'Empty = the default AWS credentials (env, profile, instance role).' })}
                    ${field('SECRET_KEY', st.secretKey, v => S(i, x => { x.secretKey = v; }), { placeholder: '${S3_SECRET_KEY}', secret: true })}
                  </div>`
                : field('BASE_DIR', st.baseDir, v => S(i, x => { x.baseDir = v; }), { placeholder: './data/files or ${FILES_DIR}', hint: 'A directory on the gateway host; created by the first upload.' })}
                <div style="display:grid;grid-template-columns:2fr 1fr;gap:10px">
                  ${field('ALLOWED_TYPES', st.allowedTypes, v => S(i, x => { x.allowedTypes = v; }), { placeholder: 'empty = any', hint: 'Comma-separated: image/*, application/pdf, text/csv … (else 415)', resolved: false })}
                  ${field('MAX_SIZE', st.maxSize, v => S(i, x => { x.maxSize = v.toUpperCase().replace(/[^0-9KMGB]/g, ''); }), { placeholder: '10MB', hint: 'Else 413', resolved: false })}
                </div>
                ${errs.length > 0 && html`<div style="display:flex;flex-direction:column;gap:4px">${errs.map(m => html`<div style=${`font:11px/1.45 ${MONO};color:oklch(0.5 0.18 25)`}>${m}</div>`)}</div>`}
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:10px;border-top:1px solid #EFEDE6">
                  <button class="btn-line" disabled=${ck && ck.busy} onClick=${() => check(st, i)} title="Checks the directory or the bucket with these settings (unsaved too); writes nothing" style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 11px;cursor:pointer;font-size:12px">${ck && ck.busy ? 'Checking…' : 'Test connection'}</button>
                  ${ck && !ck.busy && html`<span style=${`font:11.5px ${MONO};color:${ck.ok ? 'oklch(0.45 0.13 155)' : 'oklch(0.5 0.18 25)'};flex:1;min-width:0;word-break:break-word`}>${ck.ok ? '✓ ' : '✗ '}${ck.message}</span>`}
                  <span style="flex:1"></span>
                  <button class="del" onClick=${() => this.ask(`Delete storage ${st.code || '(unnamed)'}?`, (!used(st.code) ? 'No step uses it.' : (cat.configStorages || []).some(y => y.name === st.code) ? `${used(st.code)} step(s) use it; the application.yml storage of the same name takes over.` : `${used(st.code)} step(s) still use it: the save will be rejected until they point elsewhere.`) + ' Stored files are not touched. Nothing changes in the database until Save & reload.', () => this.mutCfg(cfg => { cfg.storages.splice(i, 1); }))} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:12px">Delete storage</button>
                </div>
              </div>`;
            })}
          </div>
          ${yml.length > 0 && html`
            <div style="margin-top:26px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2">FROM APPLICATION.YML · gateway.storages · read-only here</div>
            <div style="margin-top:8px;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(420px,100%),1fr));gap:14px">
              ${yml.map(y => html`
                <div style="background:#FAF9F6;border:1px solid #E4E1D8;border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:6px">
                  <div style="display:flex;align-items:center;gap:10px"><span style=${`font:600 13px ${MONO};flex:1`}>${y.name}</span><span style=${`font:600 10px ${MONO};color:#fff;background:${C.file};padding:2px 6px;border-radius:4px`}>${y.type.toUpperCase()}</span><span style=${`font:11px ${MONO};color:#9A9CA2`}>${used(y.name)} steps</span></div>
                  <div style=${`font:11.5px ${MONO};color:#3E4047;word-break:break-all`}>${y.location}</div>
                  <div style="font-size:11.5px;color:#6A6D75">${y.allowedTypes.length ? 'allows ' + y.allowedTypes.join(', ') : 'any type'}${y.maxSize ? ' · max ' + Math.round(y.maxSize / 1048576 * 10) / 10 + ' MB' : ''}</div>
                  <div><button class="btn-line ro-hide" onClick=${() => this.mutCfg(cfg => { cfg.storages = cfg.storages || []; cfg.storages.push({ ...blank(y.name, y.type === 's3' ? 'S3' : 'LOCAL'), ...(y.type === 's3' ? {} : { baseDir: y.location.replace(/^file:\/\//, '').replace(/\/$/, '') }), allowedTypes: y.allowedTypes.join(','), maxSize: y.maxSize ? Math.round(y.maxSize / 1048576) + 'MB' : '' }); })} title="Copies it into the database, where it can be edited; the database row then wins" style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 10px;cursor:pointer;font-size:12px">Override in database</button></div>
                </div>`)}
            </div>`}
        </div>
      </div>`;
  }

  /** Flows (and where in them) whose rules use error map {@code code}. */
  errorMapUses(code) {
    const out = [];
    this.state.cfg.flows.forEach(f => {
      const n = [...f.response, ...f.steps.flatMap(st => st.rules), ...(f.responses || []).flatMap(r => r.rules)].filter(r => r.em === code).length;
      if (n) out.push(f.code + (n > 1 ? ' ×' + n : ''));
    });
    return out;
  }

  renderErrorMaps() {
    const s = this.state; const maps = s.cfg.errorMaps || [];
    const val = e => e.currentTarget.value;
    const upd = (i, fn) => this.mutCfg(cfg => fn(cfg.errorMaps[i], cfg));
    const each = (cfg, fn) => cfg.flows.forEach(f => [...f.response, ...f.steps.flatMap(st => st.rules), ...(f.responses || []).flatMap(r => r.rules)].forEach(fn));
    const add = () => {
      let k = 1; while (maps.some(x => x.code === 'NEW_ERROR_MAP_' + k)) k++; const code = 'NEW_ERROR_MAP_' + k;
      this.mutCfg(cfg => { cfg.errorMaps = cfg.errorMaps || []; cfg.errorMaps.push({ code, desc: '', text: '[\n  {"errorCode": "VALIDATION_FAILED", "httpStatus": 400, "generalMessage": "Some of the data you entered is not valid."}\n]' }); });
      this.setState({ emQ: '', focusEm: code });
    };
    const rename = (i, old, v) => this.mutCfg(cfg => {
      if (!v || (v !== old && cfg.errorMaps.some(x => x.code === v))) return;
      cfg.errorMaps[i].code = v; each(cfg, r => { if (r.em === old) r.em = v; });
      setTimeout(() => this.setState({ focusEm: v }), 0);
    });
    const q = (s.emQ || '').trim().toLowerCase();
    const has = v => String(v == null ? '' : v).toLowerCase().includes(q);
    const rows = maps.map((x, i) => ({ x, i, info: emInfo(x.text), uses: this.errorMapUses(x.code) }))
      .filter(r => !q || has(r.x.code) || has(r.x.desc) || r.uses.some(has) || r.info.fields.some(has));
    const grid = 'display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1.6fr) 80px minmax(0,2fr) minmax(0,1.4fr);gap:12px;align-items:center';
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1180px;margin:0 auto">
          ${pageHead('Error maps', html`Lists of errors as JSON (e.g. one object per error code, with its HTTP status, service and messages). A mapping rule picks one field of the first entry that matches its conditions, e.g. ${mono('generalMessage')} where ${mono('errorCode')} = the backend's code; no match gives the rule's default. ${mono('gw_error_map')}`, '+ New error map', add)}
          <div style="margin-top:18px;display:flex;align-items:center;gap:10px">
            <input id="list-search" class="inp ro-ok" value=${s.emQ || ''} onInput=${e => this.setState({ emQ: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ emQ: '' }); }}
              placeholder="Search code, description, field name or the flow using it…  ( / )" style=${inputStyle(34, 12.5) + ';max-width:460px'}/>
            <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${q ? rows.length + ' of ' + maps.length : maps.length} error map${maps.length === 1 ? '' : 's'}</span>
          </div>
          ${maps.length === 0 ? html`<div style="margin-top:14px;padding:22px;border:1.5px dashed #C9C6BC;border-radius:10px;color:#6A6D75;text-align:center">No error maps yet. Create one with <b>+ New error map</b> and paste a JSON array into it.</div>` : html`
          <div style="margin-top:12px;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:auto">
            <div style=${`${grid};min-width:880px;padding:10px 16px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2;border-bottom:1px solid #EFEDE6`}>
              <span>CODE</span><span>DESCRIPTION</span><span>ENTRIES</span><span>FIELDS</span><span>USED BY</span>
            </div>
            ${rows.length === 0 && html`<div style="padding:22px 16px;color:#6A6D75;font-size:12.5px">Nothing matches “${s.emQ}”.</div>`}
            ${rows.map(({ x, i, info, uses }) => {
              const errs = s.problems.filter(m => m.includes(`error map '${x.code}'`));
              const open = s.focusEm === x.code;
              return html`
              <div id=${'errormap-' + x.code} class="row" onClick=${() => this.setState({ focusEm: open ? null : x.code })} style=${`${grid};min-width:880px;padding:11px 16px;border-bottom:1px solid #F3F1EC;cursor:pointer;background:${open ? '#FAF9F6' : ''}`}>
                <div style="display:flex;align-items:center;gap:7px;min-width:0">
                  <span style=${`font:600 12.5px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${x.code}</span>
                  ${(errs.length > 0 || info.err) && html`<span title=${info.err || errs.join('\n')} style=${`flex:none;min-width:16px;height:16px;border-radius:8px;padding:0 4px;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>!</span>`}
                </div>
                <span class="hscroll" style="font-size:12px;color:#6A6D75;white-space:nowrap">${x.desc || '—'}</span>
                <span style=${`font:11.5px ${MONO};color:#3E4047`}>${info.err ? '—' : info.count}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:#3E4047;white-space:nowrap`}>${info.fields.slice(0, 6).join(', ') || '—'}${info.fields.length > 6 ? ', …' : ''}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:#6A6D75;white-space:nowrap`}>${uses.length ? uses.join(', ') : 'not used'}</span>
              </div>
              ${open && html`
              <div style="padding:14px 18px 16px;border-bottom:1px solid #E4E1D8;background:#FAF9F6;display:flex;flex-direction:column;gap:10px;min-width:880px">
                <label style="display:flex;flex-direction:column;gap:5px;max-width:420px">${label10('CODE')}
                  <input class="inp" value=${x.code} onChange=${e => rename(i, x.code, val(e).toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} title="Rename (applies when the field loses focus; the rules using it follow)" style=${inputStyle(32, 12.5)}/>
                </label>
                <input class="inp" value=${x.desc} onInput=${e => { const v = val(e); upd(i, y => { y.desc = v; }); }} placeholder="description (optional)" style=${inputStyle(30, 12)}/>
                <div style="display:flex;align-items:baseline;gap:10px">${label10('ENTRIES · JSON ARRAY OF OBJECTS')}<span style=${`font:11px ${MONO};color:${info.err ? 'oklch(0.5 0.18 25)' : '#6A6D75'}`}>${info.err ? info.err : info.count + ' entr' + (info.count === 1 ? 'y' : 'ies') + ' · fields: ' + (info.fields.join(', ') || 'none')}</span></div>
                <${CodeArea} value=${x.text} onInput=${v => upd(i, y => { y.text = v; })} invalid=${!!info.err} height=${560} readOnly=${this.ro} placeholder='[{"errorCode": "VALIDATION_FAILED", "generalMessage": "..."}]'/>
                ${errList(errs)}
                <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                  <button class="ro-hide" disabled=${!!info.err} onClick=${() => upd(i, y => { y.text = pretty(JSON.parse(y.text)); })} style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">Format</button>
                  <span style="font-size:11.5px;color:#9A9CA2">Use it in a flow: Mapping → drag it from ERROR MAPS onto a rule, or <b>+ Error map rule</b>.</span>
                  <span style="flex:1"></span>
                  <button class="del" onClick=${() => this.ask(`Delete error map ${x.code || '(unnamed)'}?`, (uses.length ? `Still used by ${uses.join(', ')}: the save will be rejected until those rules are changed.` : 'Nothing uses it.') + ' Nothing changes in the database until Save & reload.', () => this.mutCfg(cfg => { cfg.errorMaps.splice(i, 1); }))} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:12px">Delete error map</button>
                </div>
              </div>`}`;
            })}
          </div>`}
        </div>
      </div>`;
  }

  renderSchemas() {
    const s = this.state;
    const val = e => e.currentTarget.value;
    const upd = (i, fn) => this.mutCfg(cfg => fn(cfg.schemas[i], cfg));
    const newSchema = () => { let k = 1; while (this.schemaCodes().includes('NEW_SCHEMA_' + k)) k++; const code = 'NEW_SCHEMA_' + k; this.mutCfg(cfg => { cfg.schemas.push({ code, desc: '', text: SCHEMA_TEMPLATE }); }); this.setState({ schQ: '' }); this.openSchema(code); };
    const rename = (i, old, v) => this.mutCfg(cfg => {
      if (!v || (v !== old && cfg.schemas.some(x => x.code === v))) return;
      cfg.schemas[i].code = v;
      cfg.flows.forEach(f => { if (f.reqSchema === old) f.reqSchema = v; if (f.respSchema === old) f.respSchema = v; f.steps.forEach(st => { if (st.respSchema === old) st.respSchema = v; }); });
      // gw:OLD references in schema texts, as text (keeps their formatting; gw:OLD_X is another code and stays)
      cfg.schemas.forEach(x => { x.text = String(x.text || '').split('"gw:' + old + '"').join('"gw:' + v + '"').split('"gw:' + old + '#').join('"gw:' + v + '#'); });
      setTimeout(() => this.setState({ focusSchema: v }), 0);
    });
    const ex = s.example || {};
    const q = (s.schQ || '').trim().toLowerCase();
    const has = v => String(v == null ? '' : v).toLowerCase().includes(q);
    // every property name in a schema (nested ones too), for the FIELDS column and the search
    // (also of the options of oneOf / anyOf / allOf and of the schemas it references with gw:CODE, each once)
    const fieldsOf = text => { const out = []; const seen = new Set(); const walk = (n, d) => { if (!n || typeof n !== 'object' || d > 8) return; if (n.properties) Object.keys(n.properties).forEach(k => { out.push({ k, d }); walk(n.properties[k], d + 1); }); if (n.items) walk(n.items, d); ['$defs', 'definitions'].forEach(x => n[x] && Object.values(n[x]).forEach(v => walk(v, d))); ['oneOf', 'anyOf', 'allOf'].forEach(x => Array.isArray(n[x]) && n[x].forEach(v => walk(v, d))); const g = gwRef(n.$ref); if (g && !seen.has(n.$ref)) { seen.add(n.$ref); walk(atPointer(gwDoc(g.code), g.frag), d); } }; try { walk(JSON.parse(text), 0); } catch (e) { /* invalid: shown in its editor */ } return out; };
    const rows = s.cfg.schemas.map((x, i) => ({ x, i, fields: fieldsOf(x.text), uses: schemaUses(s.cfg, x.code) }))
      .filter(r => !q || has(r.x.code) || has(r.x.desc) || r.uses.some(has) || r.fields.some(f => has(f.k)));
    const grid = 'display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1.6fr) minmax(0,2fr) minmax(0,1.6fr);gap:12px;align-items:center';
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:28px 32px 60px">
        <div style="max-width:1180px;margin:0 auto">
          ${pageHead('JSON schemas', html`Validators for request bodies, client responses and downstream answers (JSON Schema draft 2020-12). An invalid inbound body is answered with 400, an invalid client response with 500. Pick them on a flow's Inbound, Client response or step. ${mono('gw_json_schema')}`, '+ New schema', newSchema)}
          <div style="margin-top:18px;display:flex;align-items:center;gap:10px">
            <input id="list-search" class="inp ro-ok" value=${s.schQ || ''} onInput=${e => this.setState({ schQ: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ schQ: '' }); }}
              placeholder="Search code, description, field name or the flow using it…  ( / )" style=${inputStyle(34, 12.5) + ';max-width:460px'}/>
            <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${q ? rows.length + ' of ' + s.cfg.schemas.length : s.cfg.schemas.length} schema${s.cfg.schemas.length === 1 ? '' : 's'}</span>
          </div>
          ${s.cfg.schemas.length === 0 ? html`<div style="margin-top:14px;padding:22px;border:1.5px dashed #C9C6BC;border-radius:10px;color:#6A6D75;text-align:center">No schemas yet. Create one here, or with <b>+ New schema</b> under a schema field in a flow's inspector (it starts from that flow's sample data).</div>` : html`
          <div style="margin-top:12px;background:#fff;border:1px solid #E4E1D8;border-radius:10px;overflow:auto">
            <div style=${`${grid};min-width:860px;padding:10px 16px;font:600 10px ${MONO};letter-spacing:.06em;color:#9A9CA2;border-bottom:1px solid #EFEDE6`}>
              <span>CODE</span><span>DESCRIPTION</span><span>FIELDS</span><span>USED BY</span>
            </div>
            ${rows.length === 0 && html`<div style="padding:22px 16px;color:#6A6D75;font-size:12.5px">Nothing matches “${s.schQ}”.</div>`}
            ${rows.map(({ x, i, fields, uses }) => {
              const errs = s.problems.filter(m => m.includes(`json schema '${x.code}'`) || m.includes(`Schema '${x.code}'`));
              const parseErr = jsonError(x.text);
              const focused = s.focusSchema === x.code; const exOpen = ex.i === i; const open = focused;
              const top = [...new Set(fields.filter(f => f.d === 0).map(f => f.k))]; const hitFields = q ? [...new Set(fields.filter(f => has(f.k)).map(f => f.k))] : [];
              const shownFields = hitFields.length ? hitFields : top;
              return html`
              <div id=${'schema-' + x.code} class="row" onClick=${() => this.setState({ focusSchema: open ? null : x.code })} style=${`${grid};min-width:860px;padding:11px 16px;border-bottom:1px solid #F3F1EC;cursor:pointer;scroll-margin-top:16px;background:${open ? '#FAF9F6' : ''}`}>
                <div style="display:flex;align-items:center;gap:7px;min-width:0">
                  <span style=${`font:600 12.5px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap`}>${x.code}</span>
                  ${(errs.length > 0 || parseErr) && html`<span title=${parseErr ? 'Not valid JSON: ' + parseErr : errs.join('\n')} style=${`flex:none;min-width:16px;height:16px;border-radius:8px;padding:0 4px;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>${parseErr ? '!' : errs.length}</span>`}
                </div>
                <span class="hscroll" style="font-size:12px;color:#6A6D75;white-space:nowrap">${x.desc || '—'}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:${hitFields.length ? '#17181C' : '#3E4047'};white-space:nowrap`}>${shownFields.slice(0, 6).join(', ') || '—'}${shownFields.length > 6 ? ', …' : ''}${hitFields.length ? html` <span style="color:#9A9CA2">(${hitFields.length} match${hitFields.length === 1 ? '' : 'es'})</span>` : html` <span style="color:#9A9CA2">${fields.length > top.length ? '· ' + fields.length + ' in all' : ''}</span>`}</span>
                <span class="hscroll" style=${`font:11.5px ${MONO};color:#6A6D75;white-space:nowrap`}>${uses.length ? uses.join(', ') : 'not used'}</span>
              </div>
              ${open && html`
              <div style="padding:14px 18px 16px;border-bottom:1px solid #E4E1D8;background:#FAF9F6;display:flex;flex-direction:column;gap:10px;min-width:860px">
                <label style="display:flex;flex-direction:column;gap:5px;max-width:420px">${label10('CODE')}
                  <input class="inp" value=${x.code} onChange=${e => rename(i, x.code, val(e).toUpperCase().replace(/[^A-Z0-9_]/g, '_'))} title="Rename (applies when the field loses focus; references follow)" style=${inputStyle(32, 12.5)}/>
                  <span style="font-size:11px;color:#9A9CA2">Renaming updates the flows and steps that use it (applies when the field loses focus).</span>
                </label>
                <input class="inp" value=${x.desc} onInput=${e => { const v = val(e); upd(i, y => { y.desc = v; }); }} placeholder="description (optional)" style=${inputStyle(30, 12)}/>
                <${CodeArea} value=${x.text} onInput=${v => upd(i, y => { y.text = v; })} invalid=${!!parseErr} height=${480} readOnly=${this.ro}/>
                ${parseErr ? html`<div style=${`font:11px/1.45 ${MONO};color:oklch(0.5 0.18 25)`}>Not valid JSON: ${parseErr}</div>` : errList(errs)}
                ${exOpen && html`
                  <div style="padding:12px;border:1px dashed #C9C6BC;border-radius:8px;display:flex;flex-direction:column;gap:8px;background:#FAF9F6">
                    <div style="font-size:12px;color:#6A6D75">Paste an example JSON document. The schema is replaced by one that accepts it: every non-null field required, types taken from the values. Tighten it afterwards (formats, lengths, enums).</div>
                    <textarea class="inp" value=${ex.text || ''} onInput=${e => this.setState({ example: { i, text: e.currentTarget.value } })} spellcheck="false" rows="8" placeholder='{"fromAccount": "1001", "amount": 150000}' style=${`border:1px solid #E4E1D8;border-radius:6px;padding:9px 11px;font:12px/1.5 ${MONO};background:#fff;resize:vertical;width:100%`}></textarea>
                    ${ex.text && jsonError(ex.text) && html`<div style=${`font:11px ${MONO};color:oklch(0.5 0.18 25)`}>Not valid JSON: ${jsonError(ex.text)}</div>`}
                    <div style="display:flex;gap:6px">
                      <button class="btn-dark" disabled=${!ex.text || !!jsonError(ex.text)} onClick=${() => { const t = schemaDoc(JSON.parse(ex.text)); upd(i, y => { y.text = t; }); this.setState({ example: null }); }} style="border:0;background:#17181C;color:#fff;border-radius:6px;padding:6px 11px;cursor:pointer;font-size:12px;font-weight:500">Replace with generated schema</button>
                      <button onClick=${() => this.setState({ example: null })} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:6px 11px;cursor:pointer;font-size:12px">Cancel</button>
                    </div>
                  </div>`}
                <div style="display:flex;gap:6px;flex-wrap:wrap">
                  <button class="ro-hide" disabled=${!!parseErr} onClick=${() => upd(i, y => { y.text = pretty(JSON.parse(y.text)); })} style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">Format</button>
                  ${!exOpen && html`<button class="ro-hide" onClick=${() => this.setState({ example: { i, text: '' } })} style="border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">Generate from example JSON…</button>`}
                  <span style="flex:1"></span>
                  <button class="del" onClick=${() => this.ask(`Delete schema ${x.code || '(unnamed)'}?`, (uses.length ? `Still used by ${uses.join(', ')}: the save will be rejected until those references are removed.` : 'Nothing uses it.') + ` Nothing changes in the database until Save & reload.`, () => this.mutCfg(cfg => { cfg.schemas.splice(i, 1); }))} title=${uses.length ? 'Still used: the save will be rejected until the references are removed' : ''} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:12px">Delete schema</button>
                </div>
              </div>`}`;
            })}
          </div>`}
        </div>
      </div>`;
  }

  // ---------- one flow ----------
  renderFlow(f) {
    const s = this.state;
    const tabs = [['Pipeline', 'pipeline'], ['Mapping', 'mapping'], ['Schemas', 'schemas'], ['Tests', 'tests'], ['Rows (SQL)', 'rows']];
    return html`
      <div style="flex:1;min-height:0;display:flex;flex-direction:column">
        <div style="height:48px;flex:none;display:flex;align-items:center;gap:12px;padding:0 16px;background:#FFFFFF;border-bottom:1px solid #E4E1D8;overflow:hidden">
          <button id="nav-back" class="btn-line" onClick=${() => this.goBack()} title=${(this.histIndex || 0) > 0 ? 'Back to the previous screen (browser Back works too)' : 'Back to Flows'} aria-label="Back" style="flex:none;width:30px;height:30px;border:1px solid #E4E1D8;background:#fff;border-radius:7px;cursor:pointer;display:grid;place-items:center;font-size:15px;color:#3E4047">←</button>
          <button class="x" onClick=${() => this.setState({ screen: 'flows' })} style="border:0;background:none;color:#6A6D75;cursor:pointer;padding:4px 0">Flows</button>
          <span style="color:#C9C6BC">/</span>
          <span title="Application" style=${`font:600 11px ${MONO};color:#6A6D75;white-space:nowrap`}>${f.application || 'DEFAULT'}</span>
          <span style="color:#C9C6BC">/</span>
          <span style=${`font:600 10.5px ${MONO};color:#fff;background:${MC[f.method] || '#555'};padding:3px 6px;border-radius:4px`}>${f.method}</span>
          <span style=${`font:500 13px ${MONO};white-space:nowrap;overflow:hidden;text-overflow:ellipsis`}>${s.catalog.apiBasePath}${f.path}</span>
          <span style=${`font:11.5px ${MONO};color:#9A9CA2`}>${f.code}</span>
          <div style="flex:1"></div>
          <button class="btn-line" onClick=${() => this.openAudit({ flow: f.code })} title="Calls of this flow, with each step's mapped request and response, and the logs" style="flex:none;border:1px solid #E4E1D8;background:#fff;border-radius:7px;padding:5px 10px;cursor:pointer;font-size:12px;font-weight:500">Audit trail →</button>
          <div style="display:flex;gap:2px;background:#F4F3EF;padding:3px;border-radius:8px;flex:none">
            ${tabs.map(([label, k]) => html`<button onClick=${() => this.setState({ tab: k }, () => this.changed())} style=${`border:0;background:${s.tab === k ? '#FFFFFF' : 'transparent'};box-shadow:${s.tab === k ? '0 1px 2px rgba(23,24,28,.12)' : 'none'};color:#17181C;padding:5px 12px;border-radius:6px;cursor:pointer;font-weight:500`}>${label}</button>`)}
          </div>
        </div>
        ${s.tab === 'pipeline' && this.renderPipeline(f)}
        ${s.tab === 'mapping' && this.renderMapping(f)}
        ${s.tab === 'schemas' && this.renderSchemasTab(f)}
        ${s.tab === 'rows' && this.renderRows(f)}
        ${s.tab === 'tests' && this.renderTests(f)}
      </div>`;
  }

  renderPipeline(f) {
    const s = this.state; const cat = s.catalog;
    const sel = s.sel || {};
    const selBorder = on => (on ? C.call : '#E2DFD6'); const selShadow = on => (on ? '0 0 0 3px oklch(0.62 0.17 42 / 0.15)' : '0 1px 2px rgba(23,24,28,.04)');
    const select = k => e => { if (e) e.stopPropagation(); this.setState({ sel: k }); };
    const isPal = z => d => d.kind === 'pal' && d.item.zone === z;
    const applyFlow = z => d => { this.mut(fl => { d.item.apply(fl); return { sel: { kind: z } }; }); };
    const chip = (label, color, clear) => ({ label, color, onRemove: e => { e.stopPropagation(); this.ask(`Remove ${label}?`, 'Takes this policy off the pipeline (its column is cleared). Nothing changes in the database until Save & reload.', () => this.mut(clear), 'Remove'); } });
    const P = this.flowProblems(f);
    // palette search: every word must appear in the label, the column/bean (sub) or the category
    const palQ = s.palQ || '';
    const words = palQ.toLowerCase().split(/\s+/).filter(Boolean);
    const fullPalette = this.palette();
    const palette = fullPalette.map(c => ({ ...c, items: c.items.filter(it => { const hay = (it.label + ' ' + it.sub + ' ' + c.cat).toLowerCase(); return words.every(w => hay.includes(w)); }) })).filter(c => c.items.length);
    const palTotal = fullPalette.reduce((n, c) => n + c.items.length, 0);
    const palCount = palette.reduce((n, c) => n + c.items.length, 0);
    const card = (on, extra = '') => `position:relative;flex:none;background:#fff;border:1px solid ${selBorder(on)};box-shadow:${selShadow(on)};border-radius:9px;padding:12px;cursor:pointer;${extra}`;

    const flowZone = this.zone('flow', isPal('flow'), applyFlow('flow'));
    const inZone = this.zone('in', isPal('in'), applyFlow('in'));
    const inChips = [];
    // schema_validation: a schema that is not checked at run time still serves mapping and docs
    const checks = part => { const m = f.validation || 'BOTH'; return m === 'BOTH' || m === part; };
    const schemaChip = (code, checked) => (checked ? 'schema ' : 'unchecked schema ') + code;
    if (f.reqSchema) inChips.push(chip(schemaChip(f.reqSchema, checks('REQUEST')), C.in, fl => { fl.reqSchema = ''; }));
    if (f.rv && (f.rv.checks.length || f.rv.byField)) {
      const by = f.rv.byField ? 'schema by ' + f.rv.byField.replace(/^\$\.request\.(body\.)?/, '') : '';
      const n = f.rv.checks.length ? f.rv.checks.length + (f.rv.checks.length === 1 ? ' check' : ' checks') : '';
      const label = (f.rv.order === 'SCHEMA_FIRST' ? [by, n] : [n, by]).filter(Boolean).join(' → ');
      inChips.push(chip(label, C.in, fl => { fl.rv = rvIn(null); }));
    }
    if (f.reqHandler) inChips.push(chip(f.reqHandler, C.java, fl => { fl.reqHandler = ''; }));

    const orders = [...new Set(f.steps.map(x => x.order))].sort((a, b) => a - b);
    const canPlace = d => d.kind === 'call' || d.kind === 'move';
    const groups = orders.map(o => {
      const steps = f.steps.filter(x => x.order === o).map(st => {
        const S2 = fl => fl.steps.find(x => x.id === st.id);
        const ch = [];
        if (st.condition) ch.push(chip('run if ' + st.condition.replace(/\$\{|\}/g, ''), C.step, fl => { S2(fl).condition = ''; }));
        if (st.success) ch.push(chip('ok if ' + st.success.replace(/\$\{|\}/g, ''), C.step, fl => { S2(fl).success = ''; }));
        if (st.timeout) ch.push(chip('timeout ' + st.timeout + 'ms', C.step, fl => { S2(fl).timeout = ''; }));
        if (st.respSchema) ch.push(chip(schemaChip(st.respSchema, st.respValidation === 'ON' || (st.respValidation !== 'OFF' && checks('RESPONSE'))), C.step, fl => { S2(fl).respSchema = ''; }));
        if (st.reqHandler) ch.push(chip(st.reqHandler, C.java, fl => { S2(fl).reqHandler = ''; }));
        if (st.respHandler) ch.push(chip(st.respHandler, C.java, fl => { S2(fl).respHandler = ''; }));
        if (st.bodyCodec) ch.push(chip(st.bodyCodec, C.java, fl => { S2(fl).bodyCodec = ''; }));
        return { st, chips: ch, problem: P.some(m => m.includes(`step '${st.name}'`)), on: sel.kind === 'step' && sel.id === st.id,
          zone: this.zone('step-' + st.id, isPal('step'), d => { this.mut(fl => { d.item.apply(S2(fl), fl); return { sel: { kind: 'step', id: st.id } }; }); }) };
      });
      return { order: o, steps, zone: this.zone('grp-' + o, canPlace, d => this.place(d, o, false)), gap: this.zone('gap-' + o, canPlace, d => this.place(d, o, true)) };
    });
    const nextO = (orders.length ? orders[orders.length - 1] : 0) + 1;
    const endGap = this.zone('end', canPlace, d => this.place(d, nextO, false));

    const outZone = this.zone('out', isPal('out'), applyFlow('out'));
    const outChips = [];
    if (f.respSchema) outChips.push(chip(schemaChip(f.respSchema, checks('RESPONSE')), C.out, fl => { fl.respSchema = ''; }));
    if (f.respHandler) outChips.push(chip(f.respHandler, C.java, fl => { fl.respHandler = ''; }));
    if (String(f.successStatus) !== '200') outChips.push(chip('success_status ' + f.successStatus, C.out, fl => { fl.successStatus = '200'; }));
    const toMap = scope => e => { if (e) e.stopPropagation(); this.setState({ tab: 'mapping', scope, preview: null }, () => this.changed()); };

    const errZone = this.zone('err', isPal('err'), applyFlow('err'));
    const ehName = f.errorHandler || 'defaultErrorHandler';
    const eh = cat.errorHandlers.find(h => h.name === ehName);
    const ehResp = /^RESPOND:/.test(ehName) ? ehName.slice(8) : null;
    const ehDesc = ehResp ? `Answered by response ${ehResp}, mapped from $.error (type, code, status, message, step, details).` : !eh ? 'Not a known ErrorHandler bean.' : eh.lookupCode ? `LookupErrorHandler · reads ${eh.codePath} of the failed call and translates it through ${eh.lookupCode}.` : ehName === 'defaultErrorHandler' ? 'Standard body: errorCode, errorMessage, correlationId, step, details.' : 'Custom ErrorHandler bean.';
    const lrows = eh && eh.lookupCode ? (s.cfg.lookups[eh.lookupCode] || []).map(r => { let t = {}; try { t = JSON.parse(r.tgt); } catch (e) { /* text target */ } return { src: r.src, status: t.status || '', code: t.errorCode || r.tgt }; }) : [];

    return html`
      <div style="flex:1;min-height:0;display:flex">
        <aside class="ro-hide" style="width:248px;flex:none;background:#FFFFFF;border-right:1px solid #E4E1D8;overflow:auto;padding:0 12px 32px">
          <div style="position:sticky;top:0;z-index:1;background:#fff;padding:14px 0 10px;margin-bottom:6px">
            <div style="position:relative">
              <input id="palette-search" class="inp" type="search" value=${palQ} placeholder="Search policies…  ( / )" autocomplete="off" spellcheck="false"
                onInput=${e => this.setState({ palQ: e.currentTarget.value })}
                onKeyDown=${e => { if (e.key === 'Escape') { this.setState({ palQ: '' }); e.currentTarget.blur(); } }}
                style=${`width:100%;height:32px;border:1px solid #E4E1D8;border-radius:7px;padding:0 28px 0 30px;font-size:12.5px;background:#FAF9F6`}/>
              <span style="position:absolute;left:10px;top:50%;transform:translateY(-50%);color:#9A9CA2;font-size:13px;pointer-events:none">⌕</span>
              ${palQ && html`<button class="x" onClick=${() => this.setState({ palQ: '' })} title="Clear (Esc)" style="position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:15px;padding:0 4px">×</button>`}
            </div>
            <div style="font-size:11.5px;color:#9A9CA2;margin:8px 4px 0;line-height:1.4">${palQ ? palCount + ' of ' + palTotal + ' policies' : 'Drag a policy onto the pipeline. Each drop sets a column or adds a row.'}</div>
          </div>
          ${palQ && palCount === 0 && html`<div style="margin:8px 4px;font-size:12px;color:#6A6D75;line-height:1.45">No policy matches “${palQ}”. Search by name, column (e.g. ${mono('condition_expr')}), bean name or category.</div>`}
          ${palette.map(c => html`
            <div style="margin-bottom:18px">
              <div style=${`display:flex;align-items:center;gap:7px;margin:0 4px 7px;font:600 10px ${MONO};letter-spacing:.08em;text-transform:uppercase;color:#6A6D75`}><span style=${`width:7px;height:7px;border-radius:2px;background:${c.color}`}></span>${c.cat}</div>
              <div style="display:flex;flex-direction:column;gap:4px">
                ${c.items.map(it => html`
                  <div class="pal" draggable="true" onDragStart=${this.ds(it.kind === 'call' ? { kind: 'call', target: it.target, sql: !!it.sql, store: !!it.store } : { kind: 'pal', item: it })} onDragEnd=${this.dragEnd} style="display:flex;align-items:center;gap:9px;padding:7px 8px 7px 9px;border:1px solid #E4E1D8;border-radius:7px;background:#FAF9F6;cursor:grab">
                    <span style=${`width:8px;height:8px;border-radius:50%;flex:none;border:2px solid ${c.color}`}></span>
                    <div style="flex:1;min-width:0">
                      <div style="font-weight:500">${it.label}</div>
                      <div style=${`font:10.5px ${MONO};color:#9A9CA2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis`} title=${it.sub}>${it.sub}</div>
                    </div>
                    ${it.java && html`<span style=${`font:600 9px ${MONO};color:#7A5B12;background:#F4EAD0;padding:2px 4px;border-radius:3px`}>JAVA</span>`}
                  </div>`)}
              </div>
            </div>`)}
        </aside>

        <div style="flex:1;min-width:0;position:relative;display:flex">
          <main style="flex:1;min-width:0;overflow:auto;background-color:#F4F3EF;background-image:radial-gradient(#D9D6CC 1px,transparent 1px);background-size:18px 18px">
            <div style="padding:28px 32px 160px;display:flex;flex-direction:column;gap:22px;width:max-content">

              <div onClick=${select({ kind: 'flow' })} ...${zoneProps(flowZone)} style=${`position:relative;align-self:flex-start;display:flex;align-items:center;gap:14px;padding:9px 14px;background:#fff;border:1px solid ${selBorder(sel.kind === 'flow')};border-radius:9px;cursor:pointer`}>
                <span style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>FLOW</span>
                <span style="font-weight:600">${f.name || f.code}</span>
                <span style=${`font:11.5px ${MONO};color:${f.serviceCode ? '#6A6D75' : C.err}`} title="service_code: the SNAP service code">service ${f.serviceCode || 'missing'}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>timeout ${f.timeout ? f.timeout + 'ms' : 'default'}</span>
                <span style=${`font:11.5px ${MONO};color:#6A6D75`}>audit ${f.audit}</span>
                ${f.validation && f.validation !== 'BOTH' && html`<span style=${`font:11.5px ${MONO};color:#6A6D75`} title="schema_validation: which schemas are checked at run time">validate ${f.validation}</span>`}
                <span style=${`font:11.5px ${MONO};color:${f.enabled ? '#6A6D75' : C.err}`}>${f.enabled ? 'enabled' : 'disabled'}</span>
                ${zoneOverlay(flowZone, C.call)}
              </div>

              <div style=${`position:relative;display:flex;align-items:flex-start;${f.steps.some(x => x.nextOk || x.nextFail) ? 'padding:44px 0 56px' : ''}`}>
                <svg ref=${el => el && requestAnimationFrame(() => drawRoutes(el, f))} aria-hidden="true" style="position:absolute;left:0;top:0;pointer-events:none;overflow:visible;z-index:2"></svg>
                <div data-ob="1" onClick=${select({ kind: 'in' })} title="Method and path" style="width:156px;flex:none;padding:12px 13px;border-radius:9px;background:#17181C;color:#F4F3EF;cursor:pointer">
                  <div style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#8E9097`}>CLIENT REQUEST</div>
                  <div style=${`margin-top:8px;font:600 12px ${MONO};color:oklch(0.75 0.14 50)`}>${f.method}</div>
                  <div style=${`margin-top:2px;font:11.5px/1.4 ${MONO};word-break:break-all`}>${cat.apiBasePath}${f.path}</div>
                </div>
                ${connector}

                <div data-ob="1" onClick=${select({ kind: 'in' })} ...${zoneProps(inZone)} style=${card(sel.kind === 'in', 'width:206px')}>
                  <div style="display:flex;align-items:center;gap:7px"><span style=${`width:7px;height:7px;border-radius:2px;background:${C.in}`}></span><span style="font-weight:600">Inbound</span></div>
                  <div style="margin-top:4px;font-size:11.5px;color:#6A6D75;line-height:1.4">Runs before any downstream call</div>
                  ${inChips.length > 0 ? html`<div style="margin-top:10px;display:flex;flex-direction:column;gap:4px">${inChips.map(chipView)}</div>`
                    : html`<div style="margin-top:10px;padding:10px;border:1px dashed #D9D6CC;border-radius:6px;font-size:11.5px;color:#9A9CA2;text-align:center">Drop schema or handler</div>`}
                  ${zoneOverlay(inZone, C.in)}
                </div>
                ${connector}

                ${groups.map(g => html`
                  <div style="display:flex;align-items:flex-start">
                    ${g.gap.active && html`
                      <div style="display:flex;align-items:flex-start">
                        <div ...${zoneProps(g.gap)} style=${`width:112px;height:120px;margin-top:20px;border:1.5px dashed ${C.call};border-radius:9px;background:${g.gap.bg};display:grid;place-items:center;text-align:center;padding:8px;font-size:11.5px;line-height:1.35;color:oklch(0.45 0.14 42)`}>Insert as step_order ${g.order}<br/>(runs before)</div>
                        ${connector}
                      </div>`}
                    <div ...${zoneProps(g.zone)} style="position:relative;width:240px;flex:none;display:flex;flex-direction:column;gap:8px">
                      <div style=${`display:flex;justify-content:space-between;align-items:center;height:16px;margin-top:-22px;font:600 10px ${MONO};letter-spacing:.06em;text-transform:uppercase;color:#6A6D75;padding:0 2px`}>
                        <span data-ob="1">step_order ${g.order}</span>
                        ${g.steps.length > 1 && html`<span style="color:oklch(0.55 0.16 42)">parallel · ${g.steps.length}</span>`}
                      </div>
                      ${g.steps.map(x => html`
                        <div data-step=${x.st.name} draggable="true" onDragStart=${this.ds({ kind: 'move', id: x.st.id })} onDragEnd=${this.dragEnd} onClick=${select({ kind: 'step', id: x.st.id })} ...${zoneProps(x.zone)} style=${card(x.on, 'padding:10px 12px;opacity:' + (x.st.enabled ? 1 : 0.55))}>
                          <div style="display:flex;align-items:center;gap:7px">
                            <span style=${`font:600 10px ${MONO};color:#fff;background:${isSql(x.st) ? C.sql : isStore(x.st) ? C.file : isTransform(x.st) ? C.tf : isCondition(x.st) ? C.cond : MC[x.st.method] || '#555'};padding:2px 5px;border-radius:4px`}>${isSql(x.st) ? 'SQL' : isStore(x.st) ? (x.st.method === 'DELETE' ? 'DELETE FILE' : 'STORE FILE') : isTransform(x.st) ? 'TRANSFORM' : isCondition(x.st) ? 'CONDITION' : x.st.method}</span>
                            <span style="font-weight:600;font-size:13.5px">${x.st.name}</span>
                            <span style="flex:1"></span>
                            ${!x.st.enabled && html`<span style=${`font:10px ${MONO};color:#9A9CA2`}>disabled</span>`}
                            ${x.problem && html`<span style=${`width:16px;height:16px;border-radius:50%;background:${C.err};color:#fff;display:grid;place-items:center;font:700 10px ${MONO}`}>!</span>`}
                          </div>
                          <div style=${`margin-top:6px;font:11px/1.4 ${MONO};color:#6A6D75;word-break:break-all`}><span style="color:#17181C">${isTransform(x.st) ? 'no call · builds $.steps.' + x.st.name + '.body' : isCondition(x.st) ? 'no call · first true case routes' : x.st.target}</span> ${isCondition(x.st) ? html`<span style="display:flex;flex-direction:column;gap:2px;margin-top:4px">${x.st.cases.slice(0, 4).map((c, n) => html`<span class="hscroll" style=${`white-space:nowrap;color:${C.cond}`}>◆ ${c.label || 'case ' + (n + 1)}${via(c.then)}</span>`)}${x.st.cases.length > 4 ? html`<span>… ${x.st.cases.length - 4} more</span>` : ''}<span style="white-space:nowrap;color:#9A9CA2">otherwise${x.st.nextOk ? via(x.st.nextOk) : ' → next step'}</span></span>` : isTransform(x.st) ? '' : isSql(x.st) ? html`<span class="code-light" style="display:block;margin-top:3px;max-height:44px;overflow:hidden;word-break:normal;overflow-wrap:anywhere">${hl(x.st.sql.replace(/\s+/g, ' ').slice(0, 140), 'sql')}</span>` : x.st.path}</div>
                          ${x.chips.length > 0 && html`<div style="margin-top:8px;display:flex;flex-direction:column;gap:4px">${x.chips.map(chipView)}</div>`}
                          <div style=${`margin-top:9px;padding-top:8px;border-top:1px solid #EFEDE6;display:flex;justify-content:space-between;font:10.5px ${MONO};color:#9A9CA2`}>
                            <span>${x.st.bodyTemplate ? templateKind(x.st.bodyTemplate).toUpperCase() + ' template · ' : ''}${isStore(x.st) && fileField(x.st) ? 'file ← ' + fileField(x.st) + ' · ' : ''}${isCondition(x.st) ? x.st.cases.length + ' case' + (x.st.cases.length === 1 ? '' : 's') : x.st.rules.length + ' ' + (isSql(x.st) ? 'parameter' : isTransform(x.st) ? 'field' : 'request') + ' rule' + (x.st.rules.length === 1 ? '' : 's')}</span>${routeTag(x.st)}
                          </div>
                          ${zoneOverlay(x.zone, C.step, 'attach to ' + x.st.name)}
                        </div>`)}
                      ${g.zone.active && html`<div style=${`height:54px;border:1.5px dashed ${C.call};border-radius:9px;background:${g.zone.bg};display:grid;place-items:center;font-size:11.5px;color:oklch(0.45 0.14 42)`}>Run in parallel at step_order ${g.order}</div>`}
                    </div>
                    ${connector}
                  </div>`)}

                ${endGap.active && html`
                  <div style="display:flex;align-items:flex-start">
                    <div ...${zoneProps(endGap)} style=${`width:132px;height:120px;border:1.5px dashed ${C.call};border-radius:9px;background:${endGap.bg};display:grid;place-items:center;text-align:center;padding:8px;font-size:11.5px;line-height:1.35;color:oklch(0.45 0.14 42)`}>New step_order ${nextO}<br/>(runs after)</div>
                    ${connector}
                  </div>`}
                ${f.steps.length === 0 && !endGap.active && html`
                  <div style="display:flex;align-items:flex-start">
                    <div style="width:200px;padding:18px 14px;border:1.5px dashed #C9C6BC;border-radius:9px;text-align:center;font-size:12px;line-height:1.45;color:#6A6D75">Drag a <b>Call</b> or a <b>Query</b> from the palette to add the first step</div>
                    ${connector}
                  </div>`}

                <div style="display:flex;flex-direction:column;gap:10px;flex:none">
                <div data-node="out" onClick=${select({ kind: 'out' })} ...${zoneProps(outZone)} style=${card(sel.kind === 'out', 'width:216px')}>
                  <div style="display:flex;align-items:center;gap:7px"><span style=${`width:7px;height:7px;border-radius:2px;background:${C.out}`}></span><span style="font-weight:600">Client response</span><span style="flex:1"></span>${((f.responses || []).length > 0 || statusFrom(f.response)) && html`<span style=${`font:600 10.5px ${MONO};color:#6A6D75;white-space:nowrap`}>${(f.responses || []).length > 0 ? 'default · ' : 'HTTP '}${statusText(f.response, f.successStatus)}</span>`}</div>
                  <div style=${`margin-top:4px;font:11px ${MONO};color:#6A6D75`}>${f.response.length} FLOW_RESPONSE rules</div>
                  <button class="btn-line" onClick=${toMap('resp')} style="margin-top:9px;width:100%;border:1px solid #E4E1D8;background:#FAF9F6;border-radius:6px;padding:6px 8px;cursor:pointer;font-size:12px;font-weight:500;text-align:left;display:flex;justify-content:space-between">Edit response mapping<span>→</span></button>
                  ${outChips.length > 0 && html`<div style="margin-top:8px;display:flex;flex-direction:column;gap:4px">${outChips.map(chipView)}</div>`}
                  ${zoneOverlay(outZone, C.out)}
                </div>
                ${(f.responses || []).map(r => html`
                  <div data-resp=${r.name} onClick=${select({ kind: 'resp', id: r.id })} style=${card(sel.kind === 'resp' && sel.id === r.id, 'width:216px')}>
                    <div style="display:flex;align-items:center;gap:7px"><span style=${`width:7px;height:7px;border-radius:2px;background:${C.out}`}></span><span style="font-weight:600">${r.name}</span><span style="flex:1"></span><span style=${`font:600 10.5px ${MONO};color:${!isInfoResp(r) && parseInt(r.status, 10) >= 400 ? C.err : '#6A6D75'};white-space:nowrap`}>${isInfoResp(r) ? 'SNAP' : 'HTTP ' + statusText(r.rules, r.status)}</span></div>
                    <div style=${`margin-top:4px;font:11px ${MONO};color:#6A6D75`}>${r.rules.length} FLOW_RESPONSE rules · ${isInfoResp(r) ? 'builds additionalInfo of SNAP responses' : f.errorHandler === 'RESPOND:' + r.name ? 'answers every failure' : f.steps.some(x => x.nextOk === 'RESPOND:' + r.name || x.nextFail === 'RESPOND:' + r.name || (x.cases || []).some(c => c.then === 'RESPOND:' + r.name)) ? 'answered by a branch' : 'no step responds with it'}</div>
                    <button class="btn-line" onClick=${toMap('resp:' + r.id)} style="margin-top:9px;width:100%;border:1px solid #E4E1D8;background:#FAF9F6;border-radius:6px;padding:6px 8px;cursor:pointer;font-size:12px;font-weight:500;text-align:left;display:flex;justify-content:space-between">Edit response mapping<span>→</span></button>
                  </div>`)}
                <button data-ob="1" class="btn-line ro-hide" title="Another response a branch can answer with (its own status and mapping)" onClick=${e => { e.stopPropagation(); this.mut(fl => { fl.responses = fl.responses || []; let k = 1; while (fl.responses.some(x => x.name === 'response' + k)) k++; const r = { id: uid('o'), name: 'response' + k, status: '200', description: '', rules: [] }; fl.responses.push(r); return { sel: { kind: 'resp', id: r.id } }; }); }} style="width:216px;border:1.5px dashed #C9C6BC;background:transparent;border-radius:9px;padding:8px;cursor:pointer;font-size:12px;color:#6A6D75">+ Response</button>
                </div>
                ${connector}
                <div data-ob="1" style="width:120px;flex:none;padding:12px 13px;border-radius:9px;background:#17181C;color:#F4F3EF">
                  <div style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#8E9097`}>CLIENT</div>
                  <div style=${`margin-top:8px;font:600 20px ${MONO};color:oklch(0.78 0.12 160)`}>${f.successStatus}</div>
                  <div style=${`margin-top:2px;font:11px ${MONO};color:#8E9097`}>+ X-Correlation-Id</div>
                </div>
              </div>

              <div onClick=${select({ kind: 'err' })} ...${zoneProps(errZone)} style=${`position:relative;align-self:flex-start;margin-left:182px;display:flex;gap:22px;align-items:flex-start;background:#fff;border:1px solid ${selBorder(sel.kind === 'err')};box-shadow:${selShadow(sel.kind === 'err')};border-radius:9px;padding:12px 14px;cursor:pointer`}>
                <div style="width:190px">
                  <div style="display:flex;align-items:center;gap:7px"><span style=${`width:7px;height:7px;border-radius:2px;background:${C.err}`}></span><span style="font-weight:600">On failure</span></div>
                  <div style="margin-top:4px;font-size:11.5px;color:#6A6D75;line-height:1.4">A STOP step fails, a schema check fails, or a mapping/handler throws</div>
                </div>
                <div style="width:220px">
                  <div style=${`font:10px ${MONO};letter-spacing:.06em;color:#9A9CA2`}>ERROR_HANDLER</div>
                  <div style=${`margin-top:4px;font:600 13px ${MONO}`}>${ehResp ? 'Respond · ' + ehResp : ehName}</div>
                  <div style="margin-top:4px;font-size:11.5px;color:#6A6D75;line-height:1.4">${ehDesc}</div>
                </div>
                ${lrows.length > 0 && html`
                  <div style="min-width:260px">
                    <div style=${`font:10px ${MONO};letter-spacing:.06em;color:#9A9CA2`}>gw_lookup_entry · ${eh.lookupCode}</div>
                    <div style="margin-top:6px;display:flex;flex-direction:column;gap:3px">
                      ${lrows.map(r => html`<div style=${`display:grid;grid-template-columns:36px 36px 1fr;gap:8px;font:11px ${MONO}`}><span style="color:#6A6D75">${r.src}</span><span style="color:oklch(0.5 0.17 25)">${r.status}</span><span>${r.code}</span></div>`)}
                    </div>
                  </div>`}
                ${zoneOverlay(errZone, C.err)}
              </div>
            </div>
          </main>

          <div style="position:absolute;left:16px;bottom:16px;max-width:min(560px,calc(100% - 32px))">
            ${P.length > 0 ? html`
              <div style="background:#fff;border:1px solid oklch(0.85 0.06 25);border-radius:9px;box-shadow:0 6px 24px rgba(23,24,28,.08);overflow:hidden">
                <div style="padding:8px 12px;background:oklch(0.96 0.025 25);font-weight:600;color:oklch(0.45 0.17 25);font-size:12px">${P.length} problem${P.length === 1 ? '' : 's'} · a save would be rejected with 422</div>
                <div style="max-height:150px;overflow:auto">
                  ${P.map(m => html`<div class="row" onClick=${() => this.setState(this.problemTarget(m, f))} style=${`padding:7px 12px;border-top:1px solid #F1EFE9;font:11px/1.45 ${MONO};cursor:pointer`}>${m}</div>`)}
                </div>
              </div>` : html`
              <div style="display:inline-flex;align-items:center;gap:7px;padding:6px 11px;background:#fff;border:1px solid #E4E1D8;border-radius:20px;font-size:12px;color:#3D6B4F"><span style="width:7px;height:7px;border-radius:50%;background:oklch(0.62 0.13 155)"></span>${this.dirty() ? 'Flow valid · ready to save' : 'Flow valid · saved'}</div>`}
          </div>
        </div>

        ${this.renderInspector(f, toMap)}
      </div>`;
  }

  // ---------- converter editor ----------
  openConv(r) {
    const name = convSplit(r.conv)[0].trim().toUpperCase();
    const cur = this.state.convEdit;
    if (cur && cur.id === r.id && !r.fromDrop) { this.setState({ convEdit: null }); return; }
    this.setState({ convEdit: { id: r.id, sample: (CONV[name] || {}).sample || '', result: undefined, error: '' } }, () => this.tryConv(r.conv));
  }
  /** Runs the converter on the sample with the server's real converters (debounced). */
  tryConv(spec) {
    clearTimeout(this.timers.conv);
    this.timers.conv = setTimeout(async () => {
      const ce = this.state.convEdit; if (!ce) return;
      try {
        const r = await this.api('POST', 'converters/try', { spec, value: ce.sample });
        this.setState(st => (st.convEdit && st.convEdit.id === ce.id ? { convEdit: { ...st.convEdit, result: r.json.result, error: r.json.error || '' } } : {}));
      } catch (e) { /* unauthorized: handled by api() */ }
    }, 200);
  }
  renderConvEditor(r, updRule) {
    const ce = this.state.convEdit;
    const parts = convSplit(r.conv); const name = parts[0].trim().toUpperCase(); const meta = CONV[name];
    const args = parts.slice(1);
    const setSpec = spec => { updRule(r.id, x => { x.conv = spec; }); this.tryConv(spec); };
    const setArg = (k, v) => { const a = meta.args.map((_, i) => args[i] ?? ''); a[k] = v; setSpec(convJoin(name, a)); };
    const setType = n => { const spec = convJoin(n, CONV[n].args.map(x => x.def)); this.setState({ convEdit: { ...ce, sample: CONV[n].sample || ce.sample, result: undefined, error: '' } }, () => setSpec(spec)); };
    const lbl = t => html`<span style=${`font:600 10px ${MONO};letter-spacing:.05em;color:#6A6D75;text-transform:uppercase`}>${t}</span>`;
    const inp = (value, onInput, extra = '') => html`<input class="inp" value=${value} onInput=${e => onInput(e.currentTarget.value)} style=${inputStyle(30, 12) + extra}/>`;
    const quick = (label, v, k) => html`<button type="button" class="btn-line ro-hide" onClick=${() => setArg(k, v)} style=${`border:1px solid ${args[k] === v ? '#17181C' : '#E4E1D8'};background:#fff;border-radius:5px;padding:2px 8px;cursor:pointer;font:11px ${MONO}`}>${label}</button>`;
    const argField = (a, k) => {
      const v = args[k] ?? '';
      if (a.kind === 'int') return inp(v, x => setArg(k, x.replace(/\D/g, '')), ';width:140px');
      if (a.kind === 'char') return html`<span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">${inp(v, x => setArg(k, x.slice(-1)), ';width:56px;text-align:center')}${quick('0', '0', k)}${quick('space', ' ', k)}${quick('*', '*', k)}${quick('-', '-', k)}</span>`;
      if (a.kind === 'date') return html`<span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        ${inp(v, x => setArg(k, x), ';flex:1;min-width:160px')}
        <select class="inp ro-hide" value="" onChange=${e => { if (e.currentTarget.value) setArg(k, e.currentTarget.value); }} style=${inputStyle(30, 12) + ';width:auto;padding:0 6px'}>
          <option value="">Common formats…</option>
          ${DATE_PRESETS.map(([f, ex]) => html`<option value=${f}>${f}  ·  ${ex}</option>`)}
        </select></span>`;
      return inp(v, x => setArg(k, x));
    };
    const why = /Unsupported field/.test(ce.error || '') ? ' (the to format asks for something the from format does not have, e.g. a time from a date-only value)'
      : /could not be parsed/.test(ce.error || '') ? ' (the value does not match the from format exactly)' : '';
    const res = ce.error ? html`<span style=${`font:12px ${MONO};color:oklch(0.5 0.18 25)`}>${ce.error}${why}</span>`
      : ce.result === undefined ? html`<span style="font-size:12px;color:#9A9CA2">…</span>`
      : html`<span class="code-light" style=${`font:600 12px ${MONO};white-space:pre;background:#fff;border:1px solid #EFEDE6;border-radius:4px;padding:2px 6px`}>${hl(JSON.stringify(ce.result), 'json')}</span>`;
    return html`
      <div style="margin:2px 0 2px 26px;padding:12px 14px;border:1px solid oklch(0.88 0.05 300);background:oklch(0.985 0.008 300);border-radius:8px;display:flex;flex-direction:column;gap:11px">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <span style="font-weight:600;font-size:13px">Converter</span>
          <select class="inp" value=${meta ? name : ''} onChange=${e => setType(e.currentTarget.value)} style=${inputStyle(30, 12) + ';width:auto;padding:0 6px'}>
            ${!meta && html`<option value="">${name} (unknown)</option>`}
            ${Object.keys(CONV).map(k => html`<option value=${k}>${CONV[k].label} · ${k}</option>`)}
          </select>
          <span style="flex:1"></span>
          <button type="button" class="btn-dark" onClick=${() => this.setState({ convEdit: null })} style="border:0;background:#17181C;color:#fff;border-radius:6px;padding:6px 12px;cursor:pointer;font-size:12px">Done</button>
        </div>
        ${meta && meta.args.map((a, k) => html`<label style="display:flex;flex-direction:column;gap:5px">${lbl(a.label)}${argField(a, k)}</label>`)}
        ${name === 'DATE_FORMAT' && html`<div style=${`font:11px/1.6 ${MONO};color:#6A6D75;background:#fff;border:1px solid #EFEDE6;border-radius:6px;padding:7px 9px`}>
          <b>yyyy</b> 2026 · <b>yy</b> 26 · <b>MM</b> 10 · <b>M</b> 10 (no leading 0) · <b>MMM</b> Oct · <b>dd</b> 09 · <b>d</b> 9 · <b>HH</b> 14 (00-23) · <b>hh</b> 02 (01-12) · <b>a</b> PM · <b>mm</b> 30 · <b>ss</b> 05 · <b>SSS</b> 123 · <b>'T'</b> literal text<br/>
          Case matters: <b>MM</b> is month, <b>mm</b> is minute. The input must match the from format exactly.</div>`}
        ${meta && meta.hint && html`<div style="font-size:11.5px;color:#6A6D75">${meta.hint}</div>`}
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding-top:9px;border-top:1px solid #EFEDE6">
          ${lbl('Try it')}
          <input class="inp ro-ok" value=${ce.sample} onInput=${e => { const v = e.currentTarget.value; this.setState({ convEdit: { ...ce, sample: v } }, () => this.tryConv(r.conv)); }} placeholder="sample value" style=${inputStyle(30, 12) + ';width:200px'}/>
          <span style="color:#ADA99E">→</span>
          ${res}
        </div>
        <label style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          ${lbl('Spec')}
          <input class="inp" value=${r.conv} onInput=${e => setSpec(e.currentTarget.value)} spellcheck="false" style=${inputStyle(28, 11.5) + ';flex:1;min-width:220px'}/>
          <span style="font-size:11px;color:#9A9CA2">gw_mapping_rule.converter · ':' in an argument is written \\:</span>
        </label>
      </div>`;
  }

  /**
   * SQL editor with syntax highlighting: a transparent-text textarea under a highlighted <pre> of the same text and
   * metrics (the pre ignores the mouse, so typing, selection and the caret are the textarea's). Grows with its text.
   */
  sqlEditor(value, onChange, lang = 'sql', placeholder = '', opts = {}) {
    const v = value || '';
    const lines = v.split('\n').length;
    const keys = e => {
      if (e.key !== 'Tab' || e.shiftKey || (this.ro && !opts.roOk)) return;
      e.preventDefault();
      const ta = e.currentTarget; const a = ta.selectionStart; const b = ta.selectionEnd;
      const next = ta.value.slice(0, a) + '  ' + ta.value.slice(b);
      onChange(next);
      requestAnimationFrame(() => { ta.selectionStart = ta.selectionEnd = a + 2; });
    };
    // grow to the wrapped height of the text (soft-wrapped long lines included)
    const fit = el => { if (el) requestAnimationFrame(() => { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; }); };
    const box = `margin:0;padding:9px 10px;font:12px/1.6 ${MONO};white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere;tab-size:2`;
    return html`
      <div class="sqled" style=${`position:relative;border:1px solid ${opts.invalid ? 'oklch(0.75 0.12 25)' : '#E4E1D8'};border-radius:6px;background:#FAF9F6`}>
        <textarea ref=${fit} class=${opts.roOk ? 'inp ro-ok' : 'inp'} placeholder=${placeholder} spellcheck="false" autocapitalize="off" autocomplete="off" value=${v} rows=${Math.max(opts.minRows || 5, lines + 1)} onInput=${e => onChange(e.currentTarget.value)} onKeyDown=${keys}
          style=${`${box};display:block;width:100%;border:0;border-radius:6px;background:transparent;color:transparent;caret-color:#17181C;resize:none;overflow:hidden`}></textarea>
        <pre aria-hidden="true" class="code-light" style=${`${box};position:absolute;inset:0;pointer-events:none;color:#2B2D33;overflow:hidden`}>${hl(v, lang)}${'\n'}</pre>
      </div>`;
  }

  /** The ${...} of a step's body template with the value each gets from the sample context. */
  renderTemplateSlots(st, f) {
    const slots = templateSlots(st.bodyTemplate);
    if (!slots.length) return null;
    const sample = this.sampleOf(f);
    return html`
      <div style="display:flex;flex-direction:column;gap:5px">
        <span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">Placeholders<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>sample value</span></span>
        ${slots.map(x => { const i = x.indexOf(':'); const path = (i < 0 ? x : x.slice(0, i)).trim(); const ok = /^(request|steps|correlationId|body)\b/.test(path);
          const v = path.startsWith('body') ? undefined : readPath(sample, path); return html`
          <div style=${`display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;background:${ok ? '#F4F3EF' : 'oklch(0.96 0.03 25)'};font:11.5px ${MONO}`}>
            <span class="hscroll" style=${`color:${C.sql};font-weight:600;max-width:60%`}>\${${x}}</span><span style="color:#ADA99E">→</span>
            <span class="hscroll" style=${`flex:1;min-width:0;color:${ok ? '#3E4047' : 'oklch(0.5 0.17 25)'}`}>${!ok ? 'must start with request, steps, correlationId or body' : path.startsWith('body') ? 'from this step\'s BODY rules' : v === undefined ? (i < 0 ? '(empty)' : 'default ' + x.slice(i + 1)) : JSON.stringify(v)}</span>
          </div>`; })}
        <span style="font-size:11px;color:#9A9CA2">Sample values come from the sample context (Mapping tab); the live preview there shows the whole body.</span>
      </div>`;
  }

  /** The :parameters of a SQL step and the rule that sets each; adds rules for the missing ones, guessing the source. */
  /** Where a branch can go from {@code st}: later steps and the flow's named responses (plus FAIL). */
  routeTargets(f, st) {
    const later = f.steps.filter(x => x.order > st.order).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
    return [...later.map(x => ({ v: x.name, l: 'Go to ' + x.name + ' · step_order ' + x.order })),
      ...(f.responses || []).filter(r => !isInfoResp(r)).map(r => ({ v: 'RESPOND:' + r.name, l: 'Respond · ' + r.name + ' · HTTP ' + statusText(r.rules, r.status) }))];
  }

  /** The cases of a condition step: when (expression) → then (route), with a label; first true wins. */
  /** Inbound → Request validation (gw_flow.request_validation): checks in order, their order against the schema, schema by field. */
  renderRequestValidation(f) {
    const rv = f.rv || rvIn(null);
    const R = fn => this.mut(fl => { fl.rv = fl.rv || rvIn(null); fn(fl.rv); });
    const box = 'border:1px solid #E4E1D8;border-radius:6px;padding:0 7px;background:#FAF9F6;min-width:0;height:28px;font:11.5px ' + MONO;
    let sample = null; try { sample = this.sampleText(f) ? JSON.parse(this.sampleText(f)) : synthSample(f, this.state.cfg.lookups); } catch (e) { /* invalid edited sample */ }
    const listId = 'rv-fields-' + f.code;
    const fields = leafPaths(sample, []).filter(p => /^\$\.request\.(body|headers|query|path)\./.test(p) && !p.includes('[*]'));
    const lookups = Object.keys(this.state.cfg.lookups);
    const schemas = this.schemaCodes();
    const label = t => html`<span style=${`font:10px ${MONO};color:#9A9CA2`}>${t}</span>`;
    const head = (t, sub) => html`<span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">${t}<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>${sub}</span></span>`;
    const inp = (value, onSet, ph, extra) => html`<input class="inp" value=${value} placeholder=${ph || ''} spellcheck="false" onInput=${e => { const v = e.currentTarget.value; onSet(v); }} style=${box + ';' + (extra || 'width:100%')}/>`;
    const C2 = (n, fn) => R(x => fn(x.checks[n]));
    const plain = arr => arr.map(v => ({ v, l: v }));
    const withCurrent = (opts, v) => (v && !opts.some(o => o.v === v) ? [...opts, { v, l: v + ' (unknown)' }] : opts);
    if (rv.raw) return html`<div style="display:flex;flex-direction:column;gap:6px">${head('Request validation', 'request_validation')}<span style="font-size:11px;color:oklch(0.5 0.18 25);line-height:1.4">The stored value is not valid JSON, so it is kept as it is. Fix it in the database (or clear it) to edit it here.</span></div>`;
    return html`
      <div style="display:flex;flex-direction:column;gap:7px">
        ${head('Request validation', 'request_validation')}
        <datalist id=${listId}>${fields.map(p => html`<option value=${p}></option>`)}</datalist>
        <select class="inp" value=${rv.order} onChange=${e => { const v = e.currentTarget.value; R(x => { x.order = v; }); }} style=${inputStyle(30, 11.5)}>
          <option value="CHECKS_FIRST">Checks first, then the schema</option>
          <option value="SCHEMA_FIRST">Schema first, then the checks</option>
        </select>
        ${rv.checks.map((c, n) => html`
          <div style=${`display:flex;flex-direction:column;gap:5px;padding:8px;border:1px solid #E4E1D8;border-left:3px solid ${C.in};border-radius:7px;background:#fff`}>
            <div style="display:flex;align-items:center;gap:6px">
              <span style=${`font:600 10px ${MONO};color:${C.in}`}>${n + 1}</span>
              <select class="inp" value=${c.check} onChange=${e => { const v = e.currentTarget.value; C2(n, x => { x.check = v; }); }} style=${box + ';flex:1;padding:0 4px;font-weight:600'}>
                ${RV_KINDS.map(k => html`<option value=${k}>${k}</option>`)}
              </select>
              <button class="ro-hide" title="Move up (checked earlier)" disabled=${n === 0} onClick=${() => R(x => { x.checks.splice(n - 1, 0, x.checks.splice(n, 1)[0]); })} style="border:0;background:none;cursor:pointer;color:#6A6D75">↑</button>
              <button class="ro-hide" title="Move down" disabled=${n === rv.checks.length - 1} onClick=${() => R(x => { x.checks.splice(n + 1, 0, x.checks.splice(n, 1)[0]); })} style="border:0;background:none;cursor:pointer;color:#6A6D75">↓</button>
              <button class="del" title="Delete check" onClick=${() => this.ask('Delete check ' + (n + 1) + '?', 'This check is removed from ' + f.code + '. Nothing changes in the database until Save & reload.', () => R(x => { x.checks.splice(n, 1); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px">×</button>
            </div>
            ${c.check !== 'EXPR' && html`<input class="inp" list=${listId} value=${c.field} placeholder="$.request.body.purpose" spellcheck="false" onInput=${e => { const v = e.currentTarget.value; C2(n, x => { x.field = v; }); }} style=${box + ';width:100%'}/>`}
            ${c.check === 'ENUM' && html`${label('ALLOWED VALUES · comma separated')}${inp(c.values, v => C2(n, x => { x.values = v; }), 'new, modify, delete')}`}
            ${c.check === 'LOOKUP' && html`${label('ALLOWED VALUES · the keys of a lookup')}<select class="inp" value=${c.lookup} onChange=${e => { const v = e.currentTarget.value; C2(n, x => { x.lookup = v; }); }} style=${inputStyle(30, 11.5)}>${[{ v: '', l: '— choose a lookup' }, ...withCurrent(plain(lookups), c.lookup)].map(o => html`<option value=${o.v}>${o.l}</option>`)}</select>`}
            ${c.check === 'PATTERN' && html`${label('REGULAR EXPRESSION · the whole value')}${inp(c.pattern, v => C2(n, x => { x.pattern = v; }), '[0-9]{10}')}`}
            ${(c.check === 'LENGTH' || c.check === 'RANGE') && html`${label(c.check === 'LENGTH' ? 'LENGTH · characters, or items of a list' : 'RANGE · a number or numeric text')}<div style="display:flex;gap:6px">${inp(c.min, v => C2(n, x => { x.min = v; }), 'min', 'flex:1')}${inp(c.max, v => C2(n, x => { x.max = v; }), 'max', 'flex:1')}</div>`}
            ${c.check === 'EXPR' && html`${label('MUST BE TRUE')}<textarea class="inp" rows="2" spellcheck="false" value=${c.expr} placeholder="\${request.body.endDate} >= \${request.body.startDate}" onInput=${e => { const v = e.currentTarget.value; C2(n, x => { x.expr = v; }); }} style=${`border:1px solid #E4E1D8;border-radius:6px;padding:5px 7px;background:#FAF9F6;width:100%;font:11.5px/1.45 ${MONO};resize:vertical`}></textarea>`}
            ${label('IF IT FAILS')}
            ${inp(c.message, v => C2(n, x => { x.message = v; }), 'message (empty = a standard one)')}
            <div style="display:flex;gap:6px;align-items:center">
              ${inp(c.code, v => C2(n, x => { x.code = v; }), 'code, e.g. PURPOSE_INVALID', 'flex:1')}
              ${c.check !== 'REQUIRED' && c.check !== 'EXPR' && html`<label title="A missing or null field passes this check" style="display:flex;align-items:center;gap:4px;font-size:11px;color:#6A6D75;white-space:nowrap"><input type="checkbox" checked=${c.optional} onChange=${() => C2(n, x => { x.optional = !x.optional; })}/>optional</label>`}
            </div>
          </div>`)}
        <button class="ro-hide" onClick=${() => R(x => { x.checks.push({ id: uid('v'), field: '', check: 'ENUM', values: '', lookup: '', pattern: '', min: '', max: '', expr: '', message: '', code: '', optional: false }); })} style="align-self:flex-start;border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Check</button>
        <div style="display:flex;flex-direction:column;gap:5px;margin-top:4px">
          ${head('Schema by field', 'schemaBy')}
          <input class="inp" list=${listId} value=${rv.byField} placeholder="$.request.body.purpose" spellcheck="false" onInput=${e => { const v = e.currentTarget.value; R(x => { x.byField = v; }); }} style=${box + ';width:100%'}/>
          ${rv.by.map((b, n) => html`
            <div style="display:flex;gap:6px;align-items:center">
              ${inp(b.value, v => R(x => { x.by[n].value = v; }), 'value, e.g. new', 'width:38%')}
              <span style="color:#ADA99E">→</span>
              <select class="inp" value=${b.schema} onChange=${e => { const v = e.currentTarget.value; R(x => { x.by[n].schema = v; }); }} style=${box + ';flex:1;padding:0 4px'}>${[{ v: '', l: '— schema' }, ...withCurrent(plain(schemas), b.schema)].map(o => html`<option value=${o.v}>${o.l}</option>`)}</select>
              <button class="del" title="Remove" onClick=${() => R(x => { x.by.splice(n, 1); })} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px">×</button>
            </div>`)}
          <button class="ro-hide" onClick=${() => R(x => { x.by.push({ id: uid('b'), value: '', schema: '' }); })} style="align-self:flex-start;border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Value</button>
        </div>
        <span style="font-size:11px;color:#9A9CA2;line-height:1.45">Checks run top to bottom; the first that fails answers 400 GW-400-VALIDATION through the flow's error handler (its message in details, plus field and code; SNAP: 400xx02 when missing, else 400xx01). A missing field fails every check unless optional. Schema by field: the value picks the request schema; other values use Request schema above, or fail without one. Only the first schema error is reported.</span>
      </div>`;
  }

  renderCases(st, f) {
    const C2 = fn => this.mut(fl => { fn(fl.steps.find(x => x.id === st.id).cases); });
    const opts = [{ v: '', l: '— choose where to go' }, { v: 'END', l: 'END · stop here, send the response' }, { v: 'FAIL', l: 'FAIL · end with 422 GW-422-BUSINESS' }, ...this.routeTargets(f, st)];
    const field = 'border:1px solid #E4E1D8;border-radius:6px;padding:5px 8px;background:#FAF9F6;width:100%;min-width:0';
    const noRoute = !st.cases.length || st.cases.some(c => !c.when.trim() || !c.then);
    return html`
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">Cases<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>checked top to bottom · first true wins</span></span>
        ${st.cases.map((c, n) => html`
          <div style=${`display:flex;flex-direction:column;gap:5px;padding:8px;border:1px solid ${!c.when.trim() || !c.then ? 'oklch(0.85 0.06 25)' : '#E4E1D8'};border-left:3px solid ${C.cond};border-radius:7px;background:#fff`}>
            <div style="display:flex;align-items:center;gap:6px">
              <span style=${`font:600 10px ${MONO};color:${C.cond}`}>${n + 1}</span>
              <input class="inp" value=${c.label} placeholder="label, e.g. too large" onInput=${e => { const v = e.currentTarget.value; C2(cs => { cs[n].label = v; }); }} style=${field + `;font:12px ${MONO};height:28px`}/>
              <button class="ro-hide" title="Move up" disabled=${n === 0} onClick=${() => C2(cs => { cs.splice(n - 1, 0, cs.splice(n, 1)[0]); })} style="border:0;background:none;cursor:pointer;color:#6A6D75">↑</button>
              <button class="ro-hide" title="Move down" disabled=${n === st.cases.length - 1} onClick=${() => C2(cs => { cs.splice(n + 1, 0, cs.splice(n, 1)[0]); })} style="border:0;background:none;cursor:pointer;color:#6A6D75">↓</button>
              <button class="del" title="Delete case" onClick=${() => this.ask('Delete case ' + (c.label || n + 1) + '?', 'This check is removed from ' + st.name + '. Nothing changes in the database until Save & reload.', () => C2(cs => { cs.splice(n, 1); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px">×</button>
            </div>
            <span style=${`display:flex;align-items:center;gap:8px;font:10px ${MONO};color:#9A9CA2`}>WHEN<span style="flex:1"></span>
              ${c.builder ? html`<button class="ro-hide" title="Edit the generated expression by hand (parentheses, arithmetic, …)" onClick=${() => C2(cs => { cs[n].builder = null; })} style="border:0;background:none;color:#6A6D75;cursor:pointer;font:10.5px inherit;text-decoration:underline">edit as expression</button>`
                : html`<button class="ro-hide" title="Build it from rows instead (replaces the expression)" onClick=${() => this.ask('Use the builder?', 'The rows replace the current expression of this case.', () => C2(cs => { cs[n].builder = { join: '&&', rows: [{ field: '', op: '==', value: '' }] }; cs[n].when = ''; }), 'Use builder')} style="border:0;background:none;color:#6A6D75;cursor:pointer;font:10.5px inherit;text-decoration:underline">use builder</button>`}</span>
            ${c.builder ? this.renderCaseBuilder(st, f, n, c, C2) : html`<textarea class="inp" rows="2" spellcheck="false" value=${c.when} placeholder="\${request.body.amount} > 50000000 && \${request.body.currency} == 'IDR'" onInput=${e => { const v = e.currentTarget.value; C2(cs => { cs[n].when = v; }); }} style=${field + `;font:11.5px/1.45 ${MONO};resize:vertical`}></textarea>`}
            <span style=${`font:10px ${MONO};color:#9A9CA2`}>THEN</span>
            <select class="inp" value=${c.then} onChange=${e => { const v = e.currentTarget.value; C2(cs => { cs[n].then = v; }); }} style=${inputStyle(30, 11.5)}>
              ${(c.then && !opts.some(o => o.v === c.then) ? [...opts, { v: c.then, l: c.then + ' (unknown)' }] : opts).map(o => html`<option value=${o.v}>${o.l}</option>`)}
            </select>
          </div>`)}
        <button class="ro-hide" onClick=${() => C2(cs => { cs.push({ id: uid('c'), when: '', then: '', label: '', builder: { join: '&&', rows: [{ field: '', op: '==', value: '' }] } }); })} style="align-self:flex-start;border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#6A6D75">+ Case</button>
        <span style="font-size:11px;color:#9A9CA2;line-height:1.45">${noRoute ? 'Every case needs a WHEN expression and where to go. ' : ''}${'Build each case from rows joined by ALL (&&) or ANY (||), or edit it as an expression: ${request.body.x}, ${request.headers.x}, ${steps.a.body.y} with == != > >= < <=, && || ! and parentheses, null. In a list: ${request.body.items[*].type} == \'A\' (any item; != means no item), ${request.body.items[type=\'A\'].status} (only the items of type A).'} To answer a validation error, add a response (Client response → + Response, e.g. 400) and choose Respond · it.</span>
      </div>`;
  }

  /** Rows of one case: field (with suggestions), operator, value; ALL (&&) / ANY (||); writes the WHEN expression. */
  renderCaseBuilder(st, f, n, c, C2) {
    const b = c.builder;
    const set = fn => C2(cs => { const x = cs[n]; x.builder = JSON.parse(JSON.stringify(x.builder || { join: '&&', rows: [] })); fn(x.builder); x.when = condExpr(x.builder); });
    let sample = null; try { sample = this.sampleText(f) ? JSON.parse(this.sampleText(f)) : synthSample(f, this.state.cfg.lookups); } catch (e) { /* invalid edited sample */ }
    const paths = leafPaths(sample, f.steps.filter(x => x.order < st.order).map(x => x.name));
    const listId = 'cond-fields-' + st.id;
    const box = 'border:1px solid #E4E1D8;border-radius:6px;background:#FAF9F6;min-width:0;height:28px;padding:0 6px';
    return html`
      <div style="display:flex;flex-direction:column;gap:5px">
        <datalist id=${listId}>${paths.map(p => html`<option value=${p}/>`)}</datalist>
        ${b.rows.length > 1 && html`<div style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:#6A6D75">match
          <select class="inp" value=${b.join} onChange=${e => { const v = e.currentTarget.value; set(x => { x.join = v; }); }} style=${box + `;font:600 11px ${MONO};width:auto`}>
            <option value="&&">ALL of these (&&)</option><option value="||">ANY of these (||)</option>
          </select></div>`}
        ${b.rows.map((r, j) => html`
          <div style="display:grid;grid-template-columns:minmax(0,0.9fr) minmax(0,1fr) 18px;gap:4px;align-items:center;padding:5px;border:1px solid #EFEDE6;border-radius:6px;background:#fff">
            <input class="inp" list=${listId} value=${r.field} placeholder="field, e.g. request.body.amount" spellcheck="false" onInput=${e => { const v = e.currentTarget.value; set(x => { x.rows[j].field = v; }); }} style=${box + `;font:11px ${MONO};grid-column:1 / span 2`}/>
            <span></span>
            <select class="inp" value=${r.op} onChange=${e => { const v = e.currentTarget.value; set(x => { x.rows[j].op = v; }); }} style=${box + ';font-size:11px'}>${COND_OPS.map(([v, l]) => html`<option value=${v}>${v.length <= 2 ? v + ' ' + l : l}</option>`)}</select>
            ${r.op === 'empty' || r.op === 'notEmpty' ? html`<span></span>` : html`<input class="inp" value=${r.value} placeholder=${r.op === 'matches' ? '^[0-9]{10}$' : "0, 'IDR' or \${request.body.x}"} spellcheck="false" onInput=${e => { const v = e.currentTarget.value; set(x => { x.rows[j].value = v; }); }} style=${box + `;font:11px ${MONO}`}/>`}
            <button class="del" title="Remove this condition" onClick=${() => set(x => { x.rows.splice(j, 1); })} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:13px;padding:0">×</button>
          </div>
          ${j < b.rows.length - 1 && html`<span style=${`font:600 10px ${MONO};color:${C.cond};padding-left:4px`}>${b.join === '||' ? 'OR' : 'AND'}</span>`}`)}
        <button class="ro-hide" onClick=${() => set(x => { x.rows.push({ field: '', op: '==', value: '' }); })} style="align-self:flex-start;border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:2px 8px;cursor:pointer;font-size:11px;color:#6A6D75">+ ${b.rows.length ? (b.join === '||' ? 'OR' : 'AND') + ' condition' : 'Condition'}</button>
        ${c.when && html`<code class="code-light" style=${`display:block;padding:5px 7px;background:#F4F3EF;border-radius:5px;font:10.5px/1.45 ${MONO};word-break:break-word`}>${hl(c.when, 'auto')}</code>`}
      </div>`;
  }

  renderSqlParams(st, f, toMap) {
    const params = sqlParams(st.sql);
    const ruleFor = p => st.rules.find(r => r.type === 'BODY' && (r.target === '$.' + p || r.target === p));
    const missing = params.filter(p => !ruleFor(p));
    const pathVars = (f.path.match(/\{([^}]+)\}/g) || []).map(x => x.slice(1, -1));
    const guessSource = p => {
      const hit = pathVars.find(v => v.toLowerCase() === p.toLowerCase());
      if (hit) return '$.request.path.' + hit;
      return (f.method === 'GET' || f.method === 'DELETE' ? '$.request.query.' : '$.request.body.') + p;
    };
    const addMissing = () => this.mut(fl => {
      const s2 = fl.steps.find(x => x.id === st.id);
      missing.forEach(p => s2.rules.push(ruleIn({ type: 'BODY', target: '$.' + p, source: guessSource(p), converter: numericParam(p) ? 'TO_NUMBER' : null, required: pathVars.some(v => v.toLowerCase() === p.toLowerCase()) })));
    });
    return html`
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">Parameters<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>:name ← rule</span></span>
        ${params.length === 0 && html`<div style="font-size:11.5px;color:#9A9CA2">No :parameters in the SQL.</div>`}
        ${params.map(p => { const r = ruleFor(p); return html`
          <div style=${`display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;background:${r ? '#F4F3EF' : 'oklch(0.96 0.03 25)'};font:11.5px ${MONO}`}>
            <span style=${`color:${C.sql};font-weight:600`}>:${p}</span>
            <span style="color:#ADA99E">←</span>
            <span class="hscroll" style=${`flex:1;min-width:0;color:${r ? '#3E4047' : 'oklch(0.5 0.17 25)'}`}>${r ? (r.source || (r.constant ? "'" + r.constant + "'" : r.fh || '?')) + (r.conv ? ' · ' + r.conv : '') + (r.def ? ' · default ' + r.def : '') : 'no rule: the save will be rejected'}</span>
          </div>`; })}
        <span style="display:flex;gap:6px;flex-wrap:wrap">
          ${missing.length > 0 && html`<button type="button" class="btn-line ro-hide" onClick=${addMissing} title="Guesses the source: a path variable of the same name, else the query string (GET / DELETE) or the request body" style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">+ Add rule${missing.length > 1 ? 's' : ''} for ${missing.map(p => ':' + p).join(', ')}</button>`}
          ${params.length > 0 && html`<button type="button" class="btn-line" onClick=${toMap(st.id)} style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">Edit sources, converters, defaults →</button>`}
        </span>
        <span style="font-size:11px;color:#9A9CA2;line-height:1.4">Path and query values are text: add a TO_NUMBER converter for numeric columns.</span>
      </div>`;
  }

  /** The {variables} of a storage step's key: built-in, set by a PATH rule, or missing (with a button to add rules). */
  renderKeyVars(st, f, toMap) {
    const builtIns = this.state.catalog.storageKeyVariables || [];
    const vars = [...new Set((String(st.path || '').match(/\{([^}/]+)\}/g) || []).map(x => x.slice(1, -1)))];
    const ruleFor = v => st.rules.find(r => r.type === 'PATH' && r.target === v);
    const missing = vars.filter(v => !ruleFor(v) && !builtIns.includes(v));
    const pathVars = (f.path.match(/\{([^}]+)\}/g) || []).map(x => x.slice(1, -1));
    const add = () => this.mut(fl => {
      const s2 = fl.steps.find(x => x.id === st.id);
      missing.forEach(v => { const pv = pathVars.find(x => x.toLowerCase() === v.toLowerCase()); s2.rules.push(ruleIn({ type: 'PATH', target: v, source: pv ? '$.request.path.' + pv : (f.method === 'GET' || f.method === 'DELETE' ? '$.request.query.' : '$.request.body.') + v, required: !!pv })); });
    });
    if (!vars.length) return null;
    return html`
      <div style="display:flex;flex-direction:column;gap:6px">
        <span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">Key variables<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>{var} ← rule or built-in</span></span>
        ${vars.map(v => { const r = ruleFor(v); const bi = builtIns.includes(v); return html`
          <div style=${`display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:6px;background:${r || bi ? '#F4F3EF' : 'oklch(0.96 0.03 25)'};font:11.5px ${MONO}`}>
            <span style=${`color:${C.file};font-weight:600`}>{${v}}</span><span style="color:#ADA99E">←</span>
            <span class="hscroll" style=${`flex:1;min-width:0;color:${r || bi ? '#3E4047' : 'oklch(0.5 0.17 25)'}`}>${r ? (r.source || (r.constant ? "'" + r.constant + "'" : '?')) : bi ? 'built in' : 'no rule: the save will be rejected'}</span>
          </div>`; })}
        <span style="display:flex;gap:6px;flex-wrap:wrap">
          ${missing.length > 0 && html`<button type="button" class="btn-line ro-hide" onClick=${add} title="From a path variable of the same name, else the query string (GET / DELETE) or the request body" style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">+ Add rule${missing.length > 1 ? 's' : ''} for ${missing.map(v => '{' + v + '}').join(', ')}</button>`}
          <button type="button" class="btn-line" onClick=${toMap(st.id)} style="border:1px solid #E4E1D8;background:#fff;border-radius:5px;padding:4px 9px;cursor:pointer;font-size:11.5px;color:#3E4047">Edit rules →</button>
        </span>
      </div>`;
  }

  renderInspector(f, toMap) {
    const s = this.state; const cat = s.catalog; const sel = s.sel || {};
    const none = (arr, l = '— none') => [{ v: '', l }, ...arr.map(v => ({ v, l: v }))];
    const plain = arr => arr.map(v => ({ v, l: v }));
    const fld = (label, col, value, kind, onSet, extra = {}) => ({ label, col, value: str(value), kind, onSet, ...extra });
    const withCurrent = (opts, v) => (v && !opts.some(o => o.v === v) ? [...opts, { v, l: v + ' (unknown)' }] : opts);
    /** The flow's schema_validation: which schemas are checked at run time (all are still used for mapping and docs). */
    const flowValidates = (f, part) => { const m = f.validation || 'BOTH'; return m === 'BOTH' || m === part; };
    /** A step's response_validation: INHERIT follows the flow, ON / OFF override it for this step's schema. */
    const validationField = (st, f, S2, what = 'response') => fld('Validate ' + what, 'response_validation', st.respValidation || 'INHERIT', 'select', (fl, v) => { S2(fl).respValidation = v; }, {
      options: [{ v: 'INHERIT', l: 'INHERIT · ' + (flowValidates(f, 'RESPONSE') ? 'checked' : 'not checked') + ' (flow: ' + (f.validation || 'BOTH') + ')' }, { v: 'ON', l: 'ON · always checked' }, { v: 'OFF', l: 'OFF · not checked (schema kept for mapping and docs)' }],
      hint: st.respSchema ? '' : 'Only matters once a schema is chosen' });
    /** "If it succeeds" / "If it fails" for a step: the default, END / FAIL, or a jump to a later step. */
    const routeFields = (st, f, S2) => {
      const later = f.steps.filter(x => x.order > st.order).sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
      const go = [...later.map(x => ({ v: x.name, l: 'Go to ' + x.name + ' · step_order ' + x.order })),
        ...(f.responses || []).filter(r => !isInfoResp(r)).map(r => ({ v: 'RESPOND:' + r.name, l: 'Respond · ' + r.name + ' · HTTP ' + statusText(r.rules, r.status) }))];
      const failV = st.nextFail || st.onFailure;
      const alone = f.steps.filter(x => x.order === st.order).length === 1;
      const warn = (st.nextOk || st.nextFail) && !alone ? 'This step branches, so it must run alone: give it a step_order no other step uses. ' : '';
      return [
        fld('If it succeeds', 'next_on_success', st.nextOk || '', 'select', (fl, v) => { S2(fl).nextOk = v; }, { options: withCurrent([{ v: '', l: 'Next step (default)' }, { v: 'END', l: 'END · stop here, send the response' }, { v: 'FAIL', l: 'FAIL · end with the error that led here' }, ...go], st.nextOk || ''),
          hint: warn + (later.length ? 'Steps passed over by a jump are SKIPPED. ' : 'No later step to jump to yet. ') + 'Respond · <name> answers with one of the flow\'s responses (Client response → + Response).' }),
        fld('If it fails', 'on_failure', failV, 'select', (fl, v) => { const x = S2(fl); if (v === 'STOP' || v === 'CONTINUE') { x.onFailure = v; x.nextFail = ''; } else { x.onFailure = 'STOP'; x.nextFail = v; } },
          { options: withCurrent([{ v: 'STOP', l: 'STOP · end with error' }, { v: 'CONTINUE', l: 'CONTINUE · record and carry on' }, { v: 'END', l: 'END · handled, send the response' }, ...go], failV),
            hint: st.nextFail ? 'The failure is handled: the flow goes on at ' + (st.nextFail === 'END' ? 'the response' : routeLabel(st.nextFail)) + ', which can read $.steps.' + st.name + '.outcome and body.' : '' }),
      ];
    };
    let insp;
    const st = sel.kind === 'step' ? f.steps.find(x => x.id === sel.id) : null;
    if (st && isSql(st)) {
      const S2 = fl => fl.steps.find(x => x.id === st.id);
      const dss = (cat.sqlDatasources || []).map(d => ({ v: d.name, l: d.name + (d.gatewayDatabase ? ' · gateway database' : '') + (d.readOnly ? ' · read-only' : '') }));
      const ro = (cat.sqlDatasources || []).find(d => d.name === st.target);
      insp = { kind: 'Database query', color: C.sql, title: st.name, table: 'gw_flow_step.sql_text', fields: [
        fld('Name', 'name', st.name, 'text', (fl, v) => renameStep(fl, S2(fl), v), { hint: 'Later rules read the rows as $.steps.' + st.name + '.body.rows' }),
        fld('Datasource', 'target_system', st.target, 'select', (fl, v) => { S2(fl).target = v; }, { options: withCurrent(dss, st.target), hint: ro && ro.readOnly ? 'Read-only: SELECT / WITH only, in a read-only transaction.' : 'gateway.sql.datasources in application.yml' }),
        fld('SQL', 'sql_text', st.sql, 'sql', (fl, v) => { S2(fl).sql = v; }, { hint: 'One statement. :name is bound from the parameter rules (never pasted into the SQL). Result: {rows, rowCount, truncated} or {updated} for INSERT / UPDATE / DELETE. Tab indents.' }),
        { kind: 'params', st, f },
        fld('Order', 'step_order', st.order, 'text', (fl, v) => { const n = parseInt(v, 10); if (n > 0) S2(fl).order = n; }, { hint: 'Same number = run in parallel' }),
        ...routeFields(st, f, S2),
        fld('Run only if', 'condition_expr', st.condition, 'area', (fl, v) => { S2(fl).condition = v; }, { placeholder: "${request.query.id} != null" }),
        fld('Success when', 'success_expr', st.success, 'area', (fl, v) => { S2(fl).success = v; }, { placeholder: '${steps.' + st.name + '.body.rowCount} > 0', hint: 'False → 422 GW-422-BUSINESS (e.g. no row found)' }),
        fld('Timeout (ms)', 'timeout_ms', st.timeout, 'text', (fl, v) => { S2(fl).timeout = v.replace(/\D/g, ''); }, { hint: 'Query timeout. Empty = ' + cat.defaultStepTimeoutMs }),
        fld('Response schema', 'response_schema_code', st.respSchema, 'select', (fl, v) => { S2(fl).respSchema = v; }, { options: withCurrent(none(this.schemaCodes()), st.respSchema) }),
        validationField(st, f, S2, 'result'),
        fld('Request handler', 'request_handler', st.reqHandler, 'select', (fl, v) => { S2(fl).reqHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.reqHandler), hint: 'Sees the parameters as the body' }),
        fld('Response handler', 'response_handler', st.respHandler, 'select', (fl, v) => { S2(fl).respHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.respHandler), hint: 'Sees the result as the body' }),
        fld('Enabled', 'enabled', String(st.enabled), 'select', (fl, v) => { S2(fl).enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · skipped with its rules' }] })
      ], mapping: { label: 'Edit parameter mapping · ' + st.rules.length + ' rules', go: toMap(st.id) },
        del: { label: 'Delete step', body: `Step ${st.name} (its SQL and ${st.rules.length} parameter rule(s)) is removed; later steps keep their order. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.steps = fl.steps.filter(x => x.id !== st.id); this.norm(fl); return { sel: { kind: 'flow' } }; }) } };
    } else if (st && isCondition(st)) {
      const S2 = fl => fl.steps.find(x => x.id === st.id);
      insp = { kind: 'Condition', color: C.cond, title: st.name, table: 'gw_flow_step · target_system CONDITION · cases', fields: [
        fld('Name', 'name', st.name, 'text', (fl, v) => renameStep(fl, S2(fl), v), { hint: 'Later steps can read which case matched: $.steps.' + st.name + '.body.matched' }),
        fld('Order', 'step_order', st.order, 'text', (fl, v) => { const n = parseInt(v, 10); if (n > 0) S2(fl).order = n; }, { hint: 'Its cases can read the request and every step with a lower order. It runs alone in its order.' }),
        { kind: 'cases', st, f },
        fld('Otherwise', 'next_on_success', st.nextOk || '', 'select', (fl, v) => { S2(fl).nextOk = v; }, { options: withCurrent([{ v: '', l: 'Next step (default)' }, { v: 'END', l: 'END · stop here, send the response' }, ...this.routeTargets(f, st)], st.nextOk || ''), hint: 'Where the flow goes when no case is true' }),
        fld('Run only if', 'condition_expr', st.condition, 'area', (fl, v) => { S2(fl).condition = v; }, { placeholder: "${request.body.amount} != null", hint: 'False = the whole check is skipped and the flow goes on to the next step' }),
        fld('Enabled', 'enabled', String(st.enabled), 'select', (fl, v) => { S2(fl).enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · skipped' }] })
      ],
        del: { label: 'Delete step', body: `Condition ${st.name} and its ${st.cases.length} case(s) are removed. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.steps = fl.steps.filter(x => x.id !== st.id); this.norm(fl); return { sel: { kind: 'flow' } }; }) } };
    } else if (st && isTransform(st)) {
      const S2 = fl => fl.steps.find(x => x.id === st.id);
      insp = { kind: 'Transform', color: C.tf, title: st.name, table: 'gw_flow_step · target_system TRANSFORM', fields: [
        fld('Name', 'name', st.name, 'text', (fl, v) => renameStep(fl, S2(fl), v), { hint: 'Later steps, conditions, templates and the response read what it builds as $.steps.' + st.name + '.body.<field>' }),
        fld('Order', 'step_order', st.order, 'text', (fl, v) => { const n = parseInt(v, 10); if (n > 0) S2(fl).order = n; }, { hint: 'It can read the request and every step with a lower order' }),
        ...routeFields(st, f, S2),
        fld('Run only if', 'condition_expr', st.condition, 'area', (fl, v) => { S2(fl).condition = v; }, { placeholder: "${steps.account.status} == 200" }),
        fld('Body template', 'body_template', st.bodyTemplate, 'template', (fl, v) => { S2(fl).bodyTemplate = v; }, { hint: 'Optional. Write the result as JSON with placeholders: ${request.body.x}, ${request.headers.x}, ${steps.a.body.y}, ${body.z} (what this step\'s rules built, with converters and lookups) and ${x:default}. Text goes inside quotes ("${…}"), numbers and arrays without. Empty = the rules alone build the result.' }), { kind: 'slots', st, f },
        fld('Success when', 'success_expr', st.success, 'area', (fl, v) => { S2(fl).success = v; }, { placeholder: '${steps.' + st.name + '.body.amount} > 0', hint: 'Checks what it built; false = the step fails (422, or its If it fails route)' }),
        fld('Result schema', 'response_schema_code', st.respSchema, 'select', (fl, v) => { S2(fl).respSchema = v; }, { options: withCurrent(none(this.schemaCodes()), st.respSchema), hint: 'Validates what it built; invalid → 500 GW-500-MAPPING' }),
        validationField(st, f, S2, 'result'),
        fld('Post-process handler', 'response_handler', st.respHandler, 'select', (fl, v) => { S2(fl).respHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.respHandler), hint: 'Optional Java MessageHandler that can change the result after the rules' }),
        fld('Enabled', 'enabled', String(st.enabled), 'select', (fl, v) => { S2(fl).enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · skipped with its rules' }] })
      ], mapping: { label: 'Edit transform mapping · ' + st.rules.length + ' rules', go: toMap(st.id) },
        del: { label: 'Delete step', body: `Transform ${st.name} and its ${st.rules.length} rule(s) are removed; steps and rules that read $.steps.${st.name} will need another source. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.steps = fl.steps.filter(x => x.id !== st.id); this.norm(fl); return { sel: { kind: 'flow' } }; }) } };
    } else if (st && isStore(st)) {
      const S2 = fl => fl.steps.find(x => x.id === st.id);
      const stores = this.allStorages();
      const sto = stores.find(x => x.name === st.target) || {};
      const kb = n => (n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? Math.round(n / 1024) + ' KB' : n + ' bytes');
      const setField = (fl, v) => {
        const s2 = S2(fl); const field = v.replace(/[^A-Za-z0-9_-]/g, '');
        const r = s2.rules.find(x => x.type === 'BODY' && x.target === '$.file');
        if (r) r.source = field ? '$.request.files.' + field : '';
        else if (field) s2.rules.unshift(ruleIn({ type: 'BODY', target: '$.file', source: '$.request.files.' + field, required: true }));
      };
      insp = { kind: 'File storage', color: C.file, title: st.name, table: 'gw_flow_step', fields: [
        fld('Name', 'name', st.name, 'text', (fl, v) => renameStep(fl, S2(fl), v), { hint: 'Later rules read the result as $.steps.' + st.name + '.body (key, location, filename, contentType, size, sha256)' }),
        fld('Storage', 'target_system', st.target, 'select', (fl, v) => { S2(fl).target = v; }, { options: withCurrent(stores.map(x => ({ v: x.name, l: x.name + ' · ' + x.type })), st.target),
          hint: (sto.location || '') + (sto.allowedTypes && sto.allowedTypes.length ? ' · allows ' + sto.allowedTypes.join(', ') : ' · any type') + (sto.maxSize ? ' · max ' + kb(sto.maxSize) : '') + ' (gateway.storages in application.yml)' }),
        fld('Operation', 'http_method', st.method, 'select', (fl, v) => { S2(fl).method = v; }, { options: [{ v: 'PUT', l: 'PUT · store the uploaded file' }, { v: 'DELETE', l: 'DELETE · delete the file at the key' }] }),
        ...(st.method !== 'DELETE' ? [fld('Uploaded file (form field)', '$.file ← $.request.files.…', fileField(st), 'text', setField, { hint: 'The multipart field holding the file, e.g. file or document; "body" for a raw upload (Content-Type: application/pdf, image/png, …).' })] : []),
        fld('Object key', 'path_template', st.path, 'text', (fl, v) => { S2(fl).path = v; }, { hint: 'Starts with /. {var} = a PATH rule, or built in: ' + (cat.storageKeyVariables || []).map(v => '{' + v + '}').join(' ') + '. Values are made safe (no / or ..).' }),
        { kind: 'keyvars', st, f },
        fld('Order', 'step_order', st.order, 'text', (fl, v) => { const n = parseInt(v, 10); if (n > 0) S2(fl).order = n; }, { hint: 'Same number = run in parallel' }),
        ...routeFields(st, f, S2),
        fld('Run only if', 'condition_expr', st.condition, 'area', (fl, v) => { S2(fl).condition = v; }, { placeholder: '${request.files.file.size} > 0' }),
        fld('Timeout (ms)', 'timeout_ms', st.timeout, 'text', (fl, v) => { S2(fl).timeout = v.replace(/\D/g, ''); }, { hint: 'Empty = ' + cat.defaultStepTimeoutMs }),
        fld('Request handler', 'request_handler', st.reqHandler, 'select', (fl, v) => { S2(fl).reqHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.reqHandler), hint: 'Sees {file, contentType} as the body; the bytes via ctx.file(field)' }),
        fld('Response handler', 'response_handler', st.respHandler, 'select', (fl, v) => { S2(fl).respHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.respHandler) }),
        fld('Enabled', 'enabled', String(st.enabled), 'select', (fl, v) => { S2(fl).enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · skipped with its rules' }] })
      ], mapping: { label: 'Edit file & key mapping · ' + st.rules.length + ' rules', go: toMap(st.id) },
        del: { label: 'Delete step', body: `Step ${st.name} and its ${st.rules.length} rule(s) are removed; stored files are not touched. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.steps = fl.steps.filter(x => x.id !== st.id); this.norm(fl); return { sel: { kind: 'flow' } }; }) } };
    } else if (st) {
      const S2 = fl => fl.steps.find(x => x.id === st.id);
      const targets = this.allTargets().map(t => t.code);
      insp = { kind: 'Downstream step', color: C.call, title: st.name, table: 'gw_flow_step', fields: [
        fld('Name', 'name', st.name, 'text', (fl, v) => renameStep(fl, S2(fl), v), { hint: 'Later rules read this call as $.steps.' + st.name }),
        fld('Target system', 'target_system', st.target, 'select', (fl, v) => { S2(fl).target = v; }, { options: withCurrent(plain(targets), st.target) }),
        fld('Method', 'http_method', st.method, 'select', (fl, v) => { S2(fl).method = v; }, { options: plain(METHODS) }),
        fld('Path', 'path_template', st.path, 'text', (fl, v) => { S2(fl).path = v; }, { hint: 'Appended to the base URL. Each {var} needs a PATH rule' }),
        fld('Order', 'step_order', st.order, 'text', (fl, v) => { const n = parseInt(v, 10); if (n > 0) S2(fl).order = n; }, { hint: 'Same number = run in parallel' }),
        ...routeFields(st, f, S2),
        fld('Run only if', 'condition_expr', st.condition, 'area', (fl, v) => { S2(fl).condition = v; }, { placeholder: "${steps.x.body.status} == 'ACTIVE'" }),
        fld('Success when', 'success_expr', st.success, 'area', (fl, v) => { S2(fl).success = v; }, { placeholder: '${steps.' + st.name + ".body.responseCode} == '00'" }),
        fld('Timeout (ms)', 'timeout_ms', st.timeout, 'text', (fl, v) => { S2(fl).timeout = v.replace(/\D/g, ''); }, { hint: 'Empty = target read timeout, else ' + cat.defaultStepTimeoutMs }),
        fld('Response schema', 'response_schema_code', st.respSchema, 'select', (fl, v) => { S2(fl).respSchema = v; }, { options: withCurrent(none(this.schemaCodes()), st.respSchema), actions: this.schemaActions(st.respSchema, () => this.sampleOf(f).steps?.[st.name]?.body, f.code + '_' + st.name.toUpperCase().replace(/[^A-Z0-9_]/g, '_') + '_RESPONSE', (fl, c) => { S2(fl).respSchema = c; }) }),
        validationField(st, f, S2),
        fld('Request handler', 'request_handler', st.reqHandler, 'select', (fl, v) => { S2(fl).reqHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.reqHandler) }),
        fld('Response handler', 'response_handler', st.respHandler, 'select', (fl, v) => { S2(fl).respHandler = v; }, { options: withCurrent(none(cat.messageHandlers), st.respHandler) }),
        fld('Wire format', 'body_codec', st.bodyCodec, 'select', (fl, v) => { S2(fl).bodyCodec = v; }, { options: withCurrent(none(cat.bodyCodecs, st.bodyTemplate && templateKind(st.bodyTemplate) === 'xml' ? '— default: ' + (/:?Envelope/.test(st.bodyTemplate) ? 'soapCodec' : 'xmlCodec') + ' (XML template)' : '— target system default'), st.bodyCodec), hint: st.bodyTemplate ? 'Decodes the response; the request is the template.' : '' }),
        fld('Response example', 'response_example', st.example, 'json', (fl, v) => { S2(fl).example = v; }, { hint: (() => { try { if (st.example) JSON.parse(st.example); return 'What ' + st.target + ' answers, as the mapping sees it. Its fields appear in the Mapping context (steps.' + st.name + '.body) to drag. Documentation only: never validates or answers traffic. Paste XML / SOAP or take the last real response in Mapping → context → body → example.'; } catch (e) { return 'Not valid JSON: ' + e.message; } })(), placeholder: '{\n  "responseCode": "00",\n  "acctName": "BUDI SANTOSO"\n}' }),
        ...(st.method !== 'GET' ? [fld('Body template', 'body_template', st.bodyTemplate, 'template', (fl, v) => { S2(fl).bodyTemplate = v; }, { hint: 'Optional. Paste the exact request (a SOAP envelope, XML, JSON): it is sent as written, namespaces and all. ${request.path.id}, ${request.body.x}, ${request.headers.x}, ${steps.a.body.y}, ${body.z} (this step\'s BODY rules, with converters) and ${x:default}. Values are XML/JSON-escaped. Empty = the body is built from the BODY rules.' }), { kind: 'slots', st, f }] : []),
        fld('Enabled', 'enabled', String(st.enabled), 'select', (fl, v) => { S2(fl).enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · skipped with its rules' }] })
      ], mapping: { label: 'Edit request mapping · ' + st.rules.length + ' rules', go: toMap(st.id) },
        del: { label: 'Delete step', body: `Step ${st.name} and its ${st.rules.length} request mapping rule(s) are removed; later steps keep their order. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.steps = fl.steps.filter(x => x.id !== st.id); this.norm(fl); return { sel: { kind: 'flow' } }; }) } };
    } else if (sel.kind === 'in') {
      insp = { kind: 'Inbound', color: C.in, title: f.method + ' ' + f.path, table: 'gw_flow', fields: [
        fld('Method', 'http_method', f.method, 'select', (fl, v) => { fl.method = v; }, { options: plain(METHODS) }),
        fld('Path', 'path_pattern', f.path, 'text', (fl, v) => { fl.path = v; }, { hint: 'Relative to ' + cat.apiBasePath + '. {name} → $.request.path.name' }),
        fld('Request schema', 'request_schema_code', f.reqSchema, 'select', (fl, v) => { fl.reqSchema = v; }, { options: withCurrent(none(this.schemaCodes()), f.reqSchema), hint: f.rv && f.rv.byField ? 'Used for the values Schema by field (below) does not list' + (f.reqSchema ? '' : '; without it they fail (400)') : flowValidates(f, 'REQUEST') ? 'Invalid body → 400' : 'Not checked (schema validation ' + f.validation + '): used for mapping and docs', actions: this.schemaActions(f.reqSchema, () => this.sampleOf(f).request?.body, f.code + '_REQUEST', (fl, c) => { fl.reqSchema = c; }) }),
        { kind: 'rv', f },
        fld('Request handler', 'request_handler', f.reqHandler, 'select', (fl, v) => { fl.reqHandler = v; }, { options: withCurrent(none(cat.messageHandlers), f.reqHandler), hint: 'MessageHandler. May short-circuit with its own response.' })
      ] };
    } else if (sel.kind === 'out') {
      const pass = statusFrom(f.response);
      insp = { kind: 'Client response · default', color: C.out, title: 'HTTP ' + statusText(f.response, f.successStatus), table: 'gw_flow', fields: [
        this.statusSource(f, pass, fl => fl.response),
        fld(pass ? 'Fallback status' : 'Success status', 'success_status', f.successStatus, 'select', (fl, v) => { fl.successStatus = v; }, { options: withCurrent(plain(['200', '201', '202', '204']), f.successStatus), hint: pass ? 'Used when the STATUS rule gives nothing (e.g. no status after a timeout)' : '' }),
        fld('Response schema', 'response_schema_code', f.respSchema, 'select', (fl, v) => { fl.respSchema = v; }, { options: withCurrent(none(this.schemaCodes()), f.respSchema), hint: flowValidates(f, 'RESPONSE') ? 'Invalid → 500' : 'Not checked (schema validation ' + f.validation + '): used for docs', actions: this.schemaActions(f.respSchema, () => this.responseExample(f), f.code + '_RESPONSE', (fl, c) => { fl.respSchema = c; }) }),
        fld('Response handler', 'response_handler', f.respHandler, 'select', (fl, v) => { fl.respHandler = v; }, { options: withCurrent(none(cat.messageHandlers), f.respHandler) })
      ], mapping: { label: 'Edit response mapping · ' + f.response.length + ' rules', go: toMap('resp') } };
    } else if (sel.kind === 'resp' && (f.responses || []).some(r => r.id === sel.id)) {
      const r = f.responses.find(x => x.id === sel.id);
      const R = fl => fl.responses.find(x => x.id === r.id);
      const used = [...f.steps.filter(x => x.nextOk === 'RESPOND:' + r.name || x.nextFail === 'RESPOND:' + r.name || (x.cases || []).some(c => c.then === 'RESPOND:' + r.name)).map(x => x.name), ...(f.errorHandler === 'RESPOND:' + r.name ? ['On failure (error_handler)'] : [])];
      insp = { kind: 'Client response', color: C.out, title: r.name + (isInfoResp(r) ? ' · SNAP' : ' · HTTP ' + statusText(r.rules, r.status)), table: 'gw_flow_response', fields: [
        fld('Name', 'name', r.name, 'text', (fl, v) => { const x = R(fl); const old = 'RESPOND:' + x.name; x.name = v.replace(/[^A-Za-z0-9_-]/g, '_'); fl.steps.forEach(y => { if (y.nextOk === old) y.nextOk = 'RESPOND:' + x.name; if (y.nextFail === old) y.nextFail = 'RESPOND:' + x.name; (y.cases || []).forEach(c => { if (c.then === old) c.then = 'RESPOND:' + x.name; }); }); if (fl.errorHandler === old) fl.errorHandler = 'RESPOND:' + x.name; }, { hint: used.length ? 'Answered by: ' + used.join(', ') + ' (their routes follow a rename)' : 'No step responds with it yet: set a step\'s If it succeeds / If it fails to Respond · ' + r.name }),
        ...(isInfoResp(r) ? [] : [this.statusSource(f, statusFrom(r.rules), fl => R(fl).rules),
        fld(statusFrom(r.rules) ? 'Fallback status' : 'Status', 'status_code', r.status, 'select', (fl, v) => { R(fl).status = v; }, { options: withCurrent(plain(['200', '201', '202', '204', '400', '404', '409', '422', '500', '502', '503']), String(r.status)), hint: statusFrom(r.rules) ? 'Used when the STATUS rule gives nothing (e.g. no status after a timeout or a connection error)' : 'The HTTP status the client gets with this response' })]),
        fld('Description', 'description', r.description, 'area', (fl, v) => { R(fl).description = v; })
      ], mapping: { label: 'Edit response mapping · ' + r.rules.length + ' rules', go: toMap('resp:' + r.id) },
        del: { label: 'Delete response', body: `Response ${r.name} and its ${r.rules.length} rule(s) are removed; steps that respond with it go back to their default route. Nothing changes in the database until Save & reload.`, go: () => this.mut(fl => { fl.responses = fl.responses.filter(x => x.id !== r.id); this.norm(fl); return { sel: { kind: 'out' } }; }) } };
    } else if (sel.kind === 'err') {
      const er = /^RESPOND:/.test(f.errorHandler || '') ? (f.responses || []).find(x => 'RESPOND:' + x.name === f.errorHandler) : null;
      insp = { kind: 'On failure', color: C.err, title: er ? 'Respond · ' + er.name : f.errorHandler || 'defaultErrorHandler', table: 'gw_flow.error_handler', fields: [
        fld('Error handler', 'error_handler', f.errorHandler, 'select', (fl, v) => { fl.errorHandler = v; }, { options: withCurrent([{ v: '', l: 'defaultErrorHandler' }, ...plain(cat.errorHandlers.map(h => h.name).filter(n => n !== 'defaultErrorHandler')),
          ...(f.responses || []).filter(x => !isInfoResp(x)).map(x => ({ v: 'RESPOND:' + x.name, l: 'Respond · ' + x.name + ' (map the error)' }))], f.errorHandler),
          hint: er ? 'Every failure no step routes itself (a STOP step fails, a schema check fails, a mapping or handler throws) is answered by response ' + er.name + '. Its rules read $.error: type, code (e.g. GW-502-DOWNSTREAM), status (what the standard response would use), message, reason, step, details; plus $.steps.<step>.status/body of a failed call. If its rules fail, the standard error is sent.'
            : 'New error codes are new lookup rows plus a save. No code change. Or pick Respond · <response> to map error responses like any other response (add one with + Response).' })
      ], mapping: er ? { label: 'Edit error mapping · ' + er.rules.length + ' rules', go: toMap('resp:' + er.id) } : undefined };
    } else {
      insp = { kind: 'Flow', color: C.flow, title: f.code, table: 'gw_flow', fields: [
        fld('Code', 'code', f.code, 'text', (fl, v) => { fl.code = v.toUpperCase().replace(/[^A-Z0-9_]/g, '_'); }, { hint: 'Appears in logs and audit' }),
        fld('Name', 'name', f.name, 'text', (fl, v) => { fl.name = v; }),
        fld('Application', 'application_code', f.application, 'select', (fl, v) => { fl.application = v; }, { options: withCurrent((s.cfg.applications || []).map(a => ({ v: a.code, l: a.code + (a.name ? ' · ' + a.name : '') })), f.application), hint: 'The group this flow is exported with (Flows page → Export).' }),
        fld('Service code', 'service_code', f.serviceCode, 'text', (fl, v) => { fl.serviceCode = v.toUpperCase().replace(/[^0-9A-Z]/g, '').slice(0, 4); }, { hint: 'Required, unique within the application, up to 4 characters. SNAP responseCode = HTTP status + its first two characters + case code (e.g. 403' + (f.serviceCode || '24').slice(0, 2) + '14). Two or four digits unless gateway.snap.service-code-pattern says otherwise.' }),
        fld('Method', 'http_method', f.method, 'select', (fl, v) => { fl.method = v; }, { options: plain(METHODS) }),
        fld('Path', 'path_pattern', f.path, 'text', (fl, v) => { fl.path = v; }, { hint: 'Relative to ' + cat.apiBasePath + '. {name} → $.request.path.name' }),
        fld('Flow timeout (ms)', 'timeout_ms', f.timeout, 'text', (fl, v) => { fl.timeout = v.replace(/\D/g, ''); }, { hint: 'Empty = ' + cat.defaultFlowTimeoutMs + '. Exceeded → 504' }),
        fld('Audit', 'audit_mode', f.audit, 'select', (fl, v) => { fl.audit = v; }, { options: plain(['INHERIT', 'ON', 'OFF']) }),
        fld('Schema validation', 'schema_validation', f.validation || 'BOTH', 'select', (fl, v) => { fl.validation = v; }, { options: [{ v: 'BOTH', l: 'BOTH · request and responses' }, { v: 'REQUEST', l: 'REQUEST · client request only' }, { v: 'RESPONSE', l: 'RESPONSE · responses only' }, { v: 'NONE', l: 'NONE · nothing checked' }],
          hint: 'Which schemas are checked at run time. Responses = each step’s response schema (a step can override) and the reply to the client. Schemas stay in use for mapping and docs.' }),
        fld('Enabled', 'enabled', String(f.enabled), 'select', (fl, v) => { fl.enabled = v === 'true'; }, { options: [{ v: 'true', l: 'true' }, { v: 'false', l: 'false · not routed' }] })
      ], del: { label: 'Delete flow', body: `${f.method} ${cat.apiBasePath}${f.path} stops being routed. Its ${f.steps.length} step(s) and ${f.response.length + f.steps.reduce((a, x) => a + x.rules.length, 0)} mapping rule(s) are removed too. Nothing changes in the database until Save & reload.`, go: () => this.mutCfg((cfg, st2) => { cfg.flows.splice(st2.cur, 1); setTimeout(() => this.setState({ screen: 'flows', cur: 0, sel: { kind: 'flow' } }), 0); }) } };
    }
    const onSet = fd => e => { const v = e.currentTarget.value; this.mut(fl => fd.onSet(fl, v)); };
    return html`
      <aside style=${`width:${insp.kind === 'Database query' ? 440 : 316}px;max-width:45vw;flex:none;background:#fff;border-left:1px solid #E4E1D8;overflow:auto`}>
        <div style="padding:14px 16px;border-bottom:1px solid #EFEDE6">
          <div style=${`display:flex;align-items:center;gap:7px;font:600 10px ${MONO};letter-spacing:.08em;text-transform:uppercase;color:#6A6D75`}><span style=${`width:7px;height:7px;border-radius:2px;background:${insp.color}`}></span>${insp.kind}</div>
          <div style="margin-top:6px;font-size:17px;font-weight:600;letter-spacing:-0.01em;word-break:break-all">${insp.title}</div>
          <div style=${`margin-top:3px;font:11px ${MONO};color:#9A9CA2`}>${insp.table}</div>
        </div>
        <div style="padding:14px 16px 28px;display:flex;flex-direction:column;gap:13px">
          ${insp.fields.map(fd => fd.kind === 'rv' ? this.renderRequestValidation(fd.f) : fd.kind === 'cases' ? this.renderCases(fd.st, fd.f) : fd.kind === 'params' ? this.renderSqlParams(fd.st, fd.f, toMap) : fd.kind === 'keyvars' ? this.renderKeyVars(fd.st, fd.f, toMap) : fd.kind === 'slots' ? this.renderTemplateSlots(fd.st, fd.f) : html`
            <label style="display:flex;flex-direction:column;gap:5px">
              <span style="display:flex;justify-content:space-between;gap:8px;font-size:12px;font-weight:500">${fd.label}<span style=${`font:10.5px ${MONO};color:#9A9CA2;font-weight:400`}>${fd.col}</span></span>
              ${fd.kind === 'text' && html`<input class="inp" value=${fd.value} onInput=${onSet(fd)} style=${inputStyle()}/>`}
              ${fd.kind === 'select' && html`<select class="inp" value=${fd.value} onChange=${onSet(fd)} style=${inputStyle() + ';padding:0 6px'}>${fd.options.map(o => html`<option value=${o.v}>${o.l}</option>`)}</select>`}
              ${fd.kind === 'sql' && this.sqlEditor(fd.value, v => this.mut(fl => fd.onSet(fl, v)))}
              ${fd.kind === 'json' && this.sqlEditor(fd.value, v => this.mut(fl => fd.onSet(fl, v)), 'json', fd.placeholder || '', { minRows: 3 })}
              ${fd.kind === 'template' && this.sqlEditor(fd.value, v => this.mut(fl => fd.onSet(fl, v)), templateKind(fd.value) === 'json' ? 'json' : 'xml', '<soapenv:Envelope xmlns:soapenv="…">\n  …<accountNum>${request.path.accountNo}</accountNum>…\n</soapenv:Envelope>')}
              ${fd.kind === 'area' && html`<textarea class="inp" value=${fd.value} onInput=${onSet(fd)} rows="3" placeholder=${fd.placeholder || ''} style=${`border:1px solid #E4E1D8;border-radius:6px;padding:7px 9px;font:11.5px/1.45 ${MONO};background:#FAF9F6;resize:vertical;width:100%`}></textarea>`}
              ${fd.hint && html`<span style="font-size:11px;color:#9A9CA2;line-height:1.4">${fd.hint}</span>`}
              ${fd.actions && html`<span style="display:flex;gap:6px;flex-wrap:wrap">${fd.actions.map(a => html`<button type="button" class=${'btn-line' + (a.label.startsWith('+') ? ' ro-hide' : '')} onClick=${e => { e.preventDefault(); a.go(); }} title=${a.title || ''} style="border:1px solid #E4E1D8;background:#FAF9F6;border-radius:5px;padding:3px 8px;cursor:pointer;font-size:11.5px;color:#3E4047">${a.label}</button>`)}</span>`}
            </label>`)}
          ${insp.mapping && html`<button class="btn-dark" onClick=${insp.mapping.go} style="margin-top:4px;border:1px solid #17181C;background:#17181C;color:#fff;border-radius:7px;padding:9px 12px;cursor:pointer;font-weight:500;display:flex;justify-content:space-between">${insp.mapping.label}<span>→</span></button>`}
          ${insp.del && html`<button class="btn-del" onClick=${() => this.ask(`${insp.del.label} ${insp.title}?`, insp.del.body, insp.del.go)} style="border:1px solid #E4E1D8;background:#fff;color:oklch(0.5 0.17 25);border-radius:7px;padding:8px 12px;cursor:pointer;font-weight:500">${insp.del.label}</button>`}
        </div>
      </aside>`;
  }

  renderMapping(f) {
    const s = this.state; const cat = s.catalog;
    // scope: a step's id, 'resp' (the default response) or 'resp:<id>' (a named response)
    const respSel = s.scope.startsWith('resp:') ? (f.responses || []).find(x => 'resp:' + x.id === s.scope) || null : null;
    const scopeStep = s.scope !== 'resp' && !respSel ? f.steps.find(x => x.id === s.scope) || null : null;
    const scope = scopeStep ? scopeStep.id : respSel ? s.scope : 'resp';
    const rules = scopeStep ? scopeStep.rules : respSel ? respSel.rules : f.response;
    const listOf = fl => (scope === 'resp' ? fl.response : scope.startsWith('resp:') ? fl.responses.find(x => 'resp:' + x.id === scope).rules : fl.steps.find(x => x.id === scope).rules);
    const updRule = (id, fn) => this.mut(fl => { const list = listOf(fl); const i = list.findIndex(x => x.id === id); fn(list[i], list, i); });

    // sample context: stored text if the developer edited it, otherwise synthesized from the rules
    const stored = this.sampleText(f);
    let sample = null, sampleErr = '';
    try { sample = stored ? JSON.parse(stored) : synthSample(f, s.cfg.lookups); } catch (e) { sampleErr = e.message; }
    const tree = [];
    const flat = (v, path, depth) => {
      Object.keys(v).forEach(k => {
        const c = v[k]; const p = /^[A-Za-z0-9_-]+$/.test(k) ? path + '.' + k : path + "['" + k + "']";
        const obj = c !== null && typeof c === 'object';
        tree.push({ key: k, path: p, depth, sample: obj ? (Array.isArray(c) ? '[' + c.length + ']' : '') : JSON.stringify(c) });
        if (Array.isArray(c)) { if (c[0] && typeof c[0] === 'object') { tree.push({ key: '[*]', path: p + '[*]', depth: depth + 1, sample: '' }); flat(c[0], p + '[*]', depth + 2); } } else if (obj) flat(c, p, depth + 1);
      });
    };
    if (sample) {
      const visible = { request: sample.request || {}, steps: {}, correlationId: 'preview-correlation-id', ...(!scopeStep && sample.error ? { error: sample.error } : {}) };
      Object.keys(sample.steps || {}).forEach(n => { const o = f.steps.find(x => x.name === n); if (!scopeStep || (o && o.order < scopeStep.order)) visible.steps[n] = sample.steps[n]; });
      flat(visible, '$', 0);
    }
    const sorted = [...f.steps].sort((a, b) => a.order - b.order);
    const scopes = [...sorted.filter(st => !isCondition(st)).map(st => ({ id: st.id, label: st.name, sub: st.order + ' ·' })), { id: 'resp', label: 'Client response', sub: '→' },
      ...(f.responses || []).map(r => ({ id: 'resp:' + r.id, label: r.name + (isInfoResp(r) ? ' · SNAP' : ' · ' + statusText(r.rules, r.status)), sub: '⇒' }))];
    /** A field the client sends, typed in the CONTEXT tree: a new rule reading it, into the current scope. */
    const addField = (section, raw) => {
      const sec = ADDABLE[section]; const name = String(raw || '').trim();
      if (!sec || !sec.re.test(name)) return;
      const source = section + '.' + (section === '$.request.headers' ? name.toLowerCase() : name);
      const leaf = name.replace(/\[\*\]/g, '').split('.').pop();
      const camel = leaf.replace(/[-_]+([a-zA-Z0-9])/g, (m, c) => c.toUpperCase());
      this.mut(fl => {
        let type = 'BODY', target = '$.' + (section === '$.request.body' ? name : camel);
        const st = scopeStep && fl.steps.find(x => x.id === scopeStep.id);
        if (st && !isSql(st) && !isStore(st) && !isTransform(st)) {
          if (section === '$.request.headers') { type = 'HEADER'; target = name; }
          if (section === '$.request.query') { type = 'QUERY'; target = name; }
          if (section === '$.request.path') { type = 'PATH'; target = name; }
        } else if (st && (isSql(st) || isTransform(st))) {
          target = '$.' + camel;
        } else if (st && isStore(st) && section === '$.request.path') {
          type = 'PATH'; target = name;
        }
        if (section === '$.request.path' && !new RegExp('\\{' + name + '\\}').test(fl.path)) fl.path = fl.path.replace(/\/+$/, '') + '/{' + name + '}';
        (st ? st.rules : listOf(fl)).push(ruleIn({ type, target, source, required: section === '$.request.path' }));
        return { ctxAdd: null, ctxAddName: '' };
      });
    };
    const ruleAccept = d => ['src', 'conv', 'lookup', 'fh', 'em'].includes(d.kind);
    /** Turns a rule into an error map rule: the map gives the value (no source / constant); guesses the usual fields. */
    const useMap = (x, code) => {
      const fields = emInfo(((s.cfg.errorMaps || []).find(m => m.code === code) || {}).text).fields;
      x.em = code; x.source = ''; x.constant = '';
      if (!x.emWhere || !x.emWhere.length) x.emWhere = [{ field: fields.find(k => /^errorcode$/i.test(k)) || fields[0] || '', input: '' }];
      if (!x.emOut || !fields.includes(x.emOut)) x.emOut = fields.find(k => /^generalmessage$/i.test(k)) || fields.find(k => /message/i.test(k)) || '';
    };
    const types = scopeStep ? (isSql(scopeStep) ? ['BODY'] : isTransform(scopeStep) ? ['BODY', 'COPY', 'REMOVE'] : isStore(scopeStep) ? ['BODY', 'PATH'] : cat.targetTypes.filter(t => t !== 'STATUS' && t !== 'FILE')) : respSel && isInfoResp(respSel) ? ['BODY', 'COPY', 'REMOVE'] : ['BODY', 'HEADER', 'STATUS', 'FILE', 'COPY', 'REMOVE'];
    /** Pass-through: the COPY rule of this scope that copies the context field at path, if any. */
    const copyOf = path => rules.find(r => r.type === 'COPY' && r.source === path);
    /** The rule (1-based number) that remaps a copied field: one that reads the field or a parent of it. */
    const remapOf = path => { const i = rules.findIndex(r => r.type !== 'COPY' && r.type !== 'FILE' && r.source && pathWithin(r.source, path)); return i < 0 ? 0 : i + 1; };
    const canCopy = types.includes('COPY');
    const toggleCopy = path => this.mut(fl => { const list = listOf(fl); const i = list.findIndex(r => r.type === 'COPY' && r.source === path); if (i >= 0) list.splice(i, 1); else list.splice(list.filter(r => r.type === 'COPY').length ? list.map(r => r.type).lastIndexOf('COPY') + 1 : 0, 0, { id: uid('r'), type: 'COPY', target: copyTarget(path), source: path, constant: '', def: '', lookup: '', conv: '', fh: '', required: false }); });

    const pv = s.preview && s.preview.key === f.code + '/' + (scopeStep ? scopeStep.name : respSel ? '@' + respSel.name : '') ? s.preview : null;
    const resText = (r, i) => {
      const x = pv && pv.rules && pv.rules[i];
      if (!x) return { t: '', c: '#9A9CA2' };
      if (x.error && r.type === 'COPY' && x.error.startsWith('not copied')) return { t: x.error, c: '#9A9CA2' };
      if (r.type === 'REMOVE') return { t: x.error && !x.error.startsWith('removed') ? 'error · ' + x.error : 'removed after the other rules', c: x.error && !x.error.startsWith('removed') ? 'oklch(0.55 0.18 25)' : '#9A9CA2' };
      if (x.error) return { t: 'error · ' + x.error, c: 'oklch(0.55 0.18 25)' };
      if (x.written) return { t: '→ ' + JSON.stringify(x.value), c: 'oklch(0.48 0.11 160)' };
      return r.required ? { t: 'missing (required)', c: 'oklch(0.55 0.18 25)' } : { t: r.em ? 'skipped · no matching entry, no default' : 'skipped · source missing', c: '#9A9CA2' };
    };
    const newZone = this.zone('rule-new', d => d.kind === 'src', d => this.mut(fl => {
      const list = listOf(fl);
      const tk = toks(d.path).filter(x => x !== '*' && typeof x !== 'number'); const key = tk[tk.length - 1] || 'value';
      const st2 = scope.startsWith('resp') ? null : fl.steps.find(x => x.id === scope);
      const pvar = st2 ? (st2.path.match(/\{([^}]+)\}/g) || []).map(v => v.slice(1, -1)).find(v => !st2.rules.some(r => r.type === 'PATH' && r.target === v)) : null;
      const isPath = pvar && /request\.path\./.test(d.path);
      list.push({ id: uid('r'), type: isPath ? 'PATH' : 'BODY', target: isPath ? pvar : '$.' + key, source: d.path, constant: '', def: '', lookup: '', conv: '', fh: '', required: !!isPath });
    }));
    const nzBorder = newZone.active ? C.in : '#C9C6BC'; const nzBg = newZone.over ? 'oklch(0.56 0.13 255 / 0.1)' : newZone.active ? 'oklch(0.56 0.13 255 / 0.04)' : 'transparent';
    const addConst = () => this.mut(fl => { listOf(fl).push({ id: uid('r'), type: 'BODY', target: '$.field', source: '', constant: '', def: '', lookup: '', conv: '', fh: '', required: false }); });
    /** A REMOVE rule for target (a body path $.x or a header name), unless one exists; runs after the other rules. */
    const addRemove = target => this.mut(fl => { const list = listOf(fl); if (!list.some(r => r.type === 'REMOVE' && r.target === target)) list.push({ id: uid('r'), type: 'REMOVE', target, source: '', constant: '', def: '', lookup: '', conv: '', fh: '', required: false }); });
    const canRemove = types.includes('REMOVE');
    const addMapRule = () => this.mut(fl => { const r = { id: uid('r'), type: 'BODY', target: '$.message', source: '', constant: '', def: '', lookup: '', conv: '', fh: '', required: false }; useMap(r, s.cfg.errorMaps[0].code); listOf(fl).push(r); });
    const dragChip = (label, payload, style) => html`<div class="pal" draggable="true" onDragStart=${this.ds(payload)} onDragEnd=${this.dragEnd} style=${`padding:4px 7px;border-radius:5px;font:11px ${MONO};cursor:grab;${style}`}>${label}</div>`;

    // preview panel
    const out = pv && pv.output;
    let line, headers = [], body = '', note, bodyLang = 'auto';
    if (scopeStep && isSql(scopeStep)) {
      line = 'SQL · ' + scopeStep.target;
      headers = sqlParams(scopeStep.sql).map(p => ({ n: ':' + p, v: out && out.body && out.body[p] !== undefined ? JSON.stringify(out.body[p]) : 'null' + (scopeStep.rules.some(r => r.target === '$.' + p) ? '' : ' · no rule') }));
      if (scopeStep.reqHandler) headers.push({ n: '…', v: 'plus whatever ' + scopeStep.reqHandler + ' changes' });
      body = scopeStep.sql; bodyLang = 'sql';
      note = 'Bound values, built by the server from the parameter rules with the real converters, lookups and field handlers; the query itself is not run here. Each :name is sent as a bind value, never pasted into the SQL.';
    } else if (scopeStep && isStore(scopeStep)) {
      const sto = this.allStorages().find(x => x.name === scopeStep.target) || {};
      const file = out && out.body && out.body.file;
      const fname = file && typeof file === 'object' ? String(file.filename || '').split(/[\\/]/).pop() : '';
      const key = scopeStep.path.replace(/\{([^}]+)\}/g, (m, k) => { const dot = fname.lastIndexOf('.'); const known = { filename: fname, name: dot > 0 ? fname.slice(0, dot) : fname, ext: dot > 0 ? fname.slice(dot + 1).toLowerCase() : '' }; return out && out.path[k] !== undefined ? out.path[k] : fname && known[k] !== undefined ? known[k] : '<' + k + '>'; }).replace(/^\/+/, '');
      line = (scopeStep.method === 'DELETE' ? 'DELETE · ' : 'STORE · ') + scopeStep.target;
      headers = [{ n: 'key', v: key }, { n: 'location', v: (sto.location || '') + key }];
      if (scopeStep.method !== 'DELETE') headers.push({ n: 'file', v: file ? (typeof file === 'object' ? (file.filename + ' · ' + file.contentType + ' · ' + file.size + ' bytes') : String(file)) : '(none: add BODY $.file ← $.request.files.<field>)' });
      if (out && out.body && out.body.contentType) headers.push({ n: 'contentType', v: out.body.contentType });
      if (sto.allowedTypes && sto.allowedTypes.length) headers.push({ n: 'allowed', v: sto.allowedTypes.join(', ') });
      if (sto.maxSize) headers.push({ n: 'max size', v: sto.maxSize + ' bytes' });
      body = out ? pretty(out.body) : ''; bodyLang = 'json';
      note = 'Built by the server from the rules; <uuid>, <yyyy> … are filled when the request runs. Nothing is stored by the preview.';
    } else if (scopeStep && isTransform(scopeStep)) {
      line = 'TRANSFORM → $.steps.' + scopeStep.name + '.body' + (scopeStep.bodyTemplate ? ' · from its body template' : '');
      if (scopeStep.bodyTemplate) { const filled = renderTemplate(scopeStep.bodyTemplate, sample || {}, out && out.body); try { body = pretty(JSON.parse(filled)); } catch (e) { body = filled; note = 'The body template does not give valid JSON yet: ' + e.message; } bodyLang = 'json'; }
      else body = out ? pretty(out.body) : '';
      if (!note) note = (scopeStep.bodyTemplate ? 'The step\'s body template, filled from the sample context; ${body.…} come from these rules (built by the server with the real converters, lookups and field handlers).' : 'Built by the server from these rules with the real converters, lookups and field handlers.') + ' Nothing is called. Later steps, conditions, templates and the response read it as $.steps.' + scopeStep.name + '.body.<field>. It can read ' + (sorted.filter(x => x.order < scopeStep.order).map(x => x.name).join(', ') || 'only the inbound request') + '.';
    } else if (scopeStep) {
      const t = this.allTargets().find(x => x.code === scopeStep.target);
      const baseUrl = t ? resolveEnv(t.base) : '<' + scopeStep.target + '?>';
      const path = scopeStep.path.replace(/\{([^}]+)\}/g, (m, k) => (out && out.path[k] !== undefined ? encodeURIComponent(out.path[k]) : m));
      const qs = out ? Object.keys(out.query).map(k => k + '=' + encodeURIComponent(out.query[k])).join('&') : '';
      line = scopeStep.method + ' ' + baseUrl.replace(/\/$/, '') + path + (qs ? '?' + qs : '');
      headers = [...(t ? t.headers.map(h => ({ n: h.n, v: resolveEnv(h.v) })) : []), ...(out ? Object.keys(out.headers).map(k => ({ n: k, v: out.headers[k] })) : []), { n: 'X-Correlation-Id', v: 'preview-correlation-id' }];
      if (scopeStep.reqHandler) headers.push({ n: '…', v: 'plus whatever ' + scopeStep.reqHandler + ' adds' });
      body = scopeStep.method === 'GET' ? '(no body is sent for GET)' : scopeStep.bodyTemplate ? renderTemplate(scopeStep.bodyTemplate, sample || {}, out && out.body) : out ? pretty(out.body) : '';
      if (scopeStep.bodyTemplate && scopeStep.method !== 'GET') bodyLang = templateKind(scopeStep.bodyTemplate) === 'json' ? 'json' : 'xml';
      note = 'Built by the server from STEP_REQUEST rules with the real converters, lookups and field handlers. This step can read ' + (sorted.filter(x => x.order < scopeStep.order).map(x => x.name).join(', ') || 'only the inbound request') + '.';
      if (scopeStep.bodyTemplate && scopeStep.method !== 'GET') note = 'The body is the step\'s body template, filled from the sample context (and ${body.…} from the BODY rules) and escaped for ' + templateKind(scopeStep.bodyTemplate).toUpperCase() + '; it is sent exactly like this. Headers, query and path come from the rules.';
    } else {
      line = 'HTTP/1.1 ' + (out && out.status != null ? out.status : respSel ? respSel.status || 200 : f.successStatus);
      headers = [{ n: 'X-Correlation-Id', v: 'preview-correlation-id' }, ...(out ? Object.keys(out.headers).map(k => ({ n: k, v: out.headers[k] })) : [])];
      body = out ? pretty(out.body) : '';
      note = 'Built by the server from FLOW_RESPONSE rules using the sample context. A STATUS rule sets the HTTP status (e.g. ← $.steps.<step>.status to pass the backend\'s through). A failed step gets the error response of ' + (f.errorHandler || 'defaultErrorHandler') + ', unless its next_on_failure routes to a named response (RESPOND:<name>), whose rules map the failure like this.';
    }
    // REMOVE rules: headers they drop are not sent (also a target system's defaults); fields and headers to pick from
    const removedH = new Set(rules.filter(r => r.type === 'REMOVE' && r.target && !r.target.startsWith('$')).map(r => r.target.toLowerCase()));
    headers = headers.filter(h => h.n === 'X-Correlation-Id' || !removedH.has(String(h.n).toLowerCase()));
    const outPaths = (v, base, acc) => {
      if (Array.isArray(v)) { const els = v.filter(x => x && typeof x === 'object' && !Array.isArray(x)); if (els.length) outPaths(Object.assign({}, ...els), base + '[*]', acc); }
      else if (v && typeof v === 'object') Object.keys(v).forEach(k => { const p = base + (/^[A-Za-z0-9_-]+$/.test(k) ? '.' + k : "['" + k + "']"); acc.push(p); outPaths(v[k], p, acc); });
      return acc;
    };
    const removable = canRemove && out ? [...outPaths(out.body, '$', []).slice(0, 80), ...headers.map(h => h.n).filter(n => n !== 'X-Correlation-Id' && n !== '…')] : [];
    const pvErrs = sampleErr ? ['sample context is not valid JSON: ' + sampleErr] : pv ? (pv.errors || []) : [];
    const sampleValue = stored !== undefined ? stored : (sample ? pretty(sample) : '');

    return html`
      <div style="flex:1;min-height:0;display:flex">
        <aside style="width:290px;flex:none;background:#fff;border-right:1px solid #E4E1D8;overflow:auto;padding:16px 10px 32px">
          <div style=${`margin:0 6px 4px;font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>CONTEXT</div>
          <div style="margin:0 6px 10px;font-size:11.5px;color:#9A9CA2;line-height:1.4">${scopeStep ? 'Inbound request plus steps with a lower step_order than ' + scopeStep.name + '.' : 'Inbound request plus every step result.'} Drag a field onto a rule${canCopy ? ', or tick a body field to pass it through unchanged' : ''}.</div>
          <div style="display:flex;flex-direction:column">
            ${tree.map(n => { const sec = ADDABLE[n.path]; return html`
              <div class="ctx" draggable="true" onDragStart=${this.ds({ kind: 'src', path: n.path })} onDragEnd=${this.dragEnd} title=${n.path} style=${`display:flex;align-items:center;gap:8px;padding:4px 6px 4px ${6 + n.depth * 14}px;border-radius:5px;cursor:grab;font:11.5px ${MONO}`}>
                ${canCopy && copyTarget(n.path) && n.key !== '[*]' && (() => { const c = copyOf(n.path); const by = c && remapOf(n.path); return html`<input type="checkbox" class="ro-hide" checked=${!!c} onClick=${e => e.stopPropagation()} onChange=${() => toggleCopy(n.path)} title=${c ? (by ? 'Pass-through, but rule ' + by + ' remaps this field, so it is not copied' : 'Passed through to ' + copyTarget(n.path) + ' unchanged. Uncheck to leave it out') : 'Pass through: copy to ' + copyTarget(n.path) + ' unchanged (a rule that maps it overrides the copy)'} style=${`flex:none;margin:0 -2px 0 0;width:12px;height:12px;cursor:pointer;accent-color:#17181C;opacity:${by ? 0.45 : 1}`}/>`; })()}
                <span style=${`color:${n.depth === 0 ? '#17181C' : n.sample === '' ? '#3E4047' : 'oklch(0.42 0.12 255)'};font-weight:${n.depth === 0 ? 600 : 400}`}>${n.key}</span>
                <span class="hscroll" style="flex:1;min-width:0;text-align:right;color:#9A9CA2">${n.sample}</span>
                ${(() => { const m = /^\$\.steps\.([^.\[]+)\.body$/.exec(n.path); const st = m && f.steps.find(x => x.name === m[1] && !isSql(x) && !isStore(x) && !isLocal(x)); return st && html`<button class="ro-hide" title=${'Teach Studio what ' + st.target + ' answers: paste an example response (JSON, XML or SOAP) or take the last real one'} onClick=${e => { e.stopPropagation(); this.setState({ exEdit: s.exEdit && s.exEdit.step === st.id ? null : { step: st.id, text: st.example || '', error: '', busy: false, note: '' } }); }} style=${`flex:none;border:1px solid ${st.example ? 'oklch(0.85 0.06 160)' : '#E4E1D8'};background:${s.exEdit && s.exEdit.step === st.id ? '#17181C' : '#fff'};color:${s.exEdit && s.exEdit.step === st.id ? '#fff' : st.example ? 'oklch(0.45 0.11 160)' : '#6A6D75'};border-radius:4px;padding:0 6px;height:18px;cursor:pointer;font:10px ${MONO}`}>${st.example ? 'example ✓' : 'example'}</button>`; })()}
                ${sec && html`<button class="ro-hide" title=${'Add a ' + sec.what + ' the client sends (creates a rule that reads it)'} onClick=${e => { e.stopPropagation(); this.setState({ ctxAdd: s.ctxAdd === n.path ? null : n.path, ctxAddName: '' }); }} style=${`flex:none;border:1px solid #E4E1D8;background:${s.ctxAdd === n.path ? '#17181C' : '#fff'};color:${s.ctxAdd === n.path ? '#fff' : '#6A6D75'};border-radius:4px;width:18px;height:18px;line-height:14px;padding:0;cursor:pointer;font-size:13px`}>+</button>`}
              </div>
              ${(() => { const m = /^\$\.steps\.([^.\[]+)\.body$/.exec(n.path); const st = m && f.steps.find(x => x.name === m[1]); const ex = s.exEdit; return st && ex && ex.step === st.id && html`
                <div style=${`display:flex;flex-direction:column;gap:6px;padding:4px 6px 10px ${20 + n.depth * 14}px`}>
                  <span style="font-size:11px;color:#6A6D75;line-height:1.4">Paste what <b>${st.target}</b> answers (JSON, XML or SOAP${this.stepCodec(st) ? ', decoded with ' + this.stepCodec(st) : ''}). Its fields appear here to drag onto rules.</span>
                  <textarea class="inp ro-ok" rows="8" spellcheck="false" value=${ex.text} onInput=${e => this.setState({ exEdit: { ...ex, text: e.currentTarget.value, error: '' } })} placeholder=${'{ "responseCode": "00", "acctName": "BUDI SANTOSO" }\nor <soapenv:Envelope …>'} style=${`border:1px solid #E4E1D8;border-radius:6px;padding:7px 8px;font:11px/1.45 ${MONO};background:#FAF9F6;resize:vertical;width:100%`}></textarea>
                  ${ex.note && html`<span style="font-size:10.5px;color:#9A9CA2;line-height:1.4">${ex.note}</span>`}
                  ${ex.error && html`<span style=${`font:10.5px/1.4 ${MONO};color:oklch(0.5 0.18 25)`}>${ex.error}</span>`}
                  <div style="display:flex;gap:6px;flex-wrap:wrap">
                    <button class="btn-dark" disabled=${ex.busy} onClick=${() => this.applyExample(f, st, ex.text)} style="border:0;background:#17181C;color:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px;font-weight:500">${ex.busy ? 'Working…' : 'Use as example'}</button>
                    <button class="btn-line" disabled=${ex.busy} title="The newest audited successful response of this step (needs audit with stored payloads)" onClick=${() => this.lastResponse(f, st)} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px">Last real response</button>
                    ${st.example && html`<button class="btn-line" onClick=${() => this.mut(fl => { fl.steps.find(x => x.id === st.id).example = ''; return { exEdit: null }; })} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px;color:oklch(0.5 0.18 25)">Remove</button>`}
                    <button class="btn-line" onClick=${() => this.setState({ exEdit: null })} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:11.5px">Cancel</button>
                  </div>
                </div>`; })()}
              ${sec && s.ctxAdd === n.path && html`
                <form onSubmit=${e => { e.preventDefault(); addField(n.path, s.ctxAddName); }} style=${`display:flex;flex-direction:column;gap:5px;padding:4px 6px 8px ${20 + n.depth * 14}px`}>
                  <input class="inp" autofocus value=${s.ctxAddName} onInput=${e => this.setState({ ctxAddName: e.currentTarget.value })} onKeyDown=${e => { if (e.key === 'Escape') this.setState({ ctxAdd: null }); }} placeholder=${sec.placeholder} spellcheck="false" style=${inputStyle(28, 11.5)}/>
                  <span style="font-size:10.5px;color:#9A9CA2;line-height:1.4">${sec.hint(scopeStep)} Enter adds it, Esc cancels.</span>
                  ${s.ctxAddName && !sec.re.test(s.ctxAddName.trim()) && html`<span style="font-size:10.5px;color:oklch(0.5 0.18 25)">${sec.invalid}</span>`}
                </form>`}`; })}
          </div>
          <div style=${`margin:22px 6px 8px;font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>CONVERTERS</div>
          <div style="display:flex;flex-wrap:wrap;gap:5px;padding:0 6px">${cat.converters.map(v => dragChip(v, { kind: 'conv', v }, 'border:1px solid #E4E1D8;background:#FAF9F6'))}</div>
          ${Object.keys(s.cfg.lookups).length > 0 && html`
            <div style=${`margin:20px 6px 8px;font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>LOOKUPS</div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;padding:0 6px">${Object.keys(s.cfg.lookups).map(v => dragChip(v, { kind: 'lookup', v }, 'border:1px solid oklch(0.88 0.05 160);background:oklch(0.97 0.02 160)'))}</div>`}
          ${(s.cfg.errorMaps || []).length > 0 && html`
            <div style=${`margin:20px 6px 8px;font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>ERROR MAPS</div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;padding:0 6px">${s.cfg.errorMaps.map(m => dragChip(m.code, { kind: 'em', v: m.code }, 'border:1px solid oklch(0.87 0.06 25);background:oklch(0.97 0.02 25)'))}</div>
            <div style="padding:6px 6px 0;font-size:11px;color:#9A9CA2;line-height:1.4">Drop on a rule: its value becomes one field of the first matching entry.</div>`}
          ${cat.fieldHandlers.length > 0 && html`
            <div style=${`margin:20px 6px 8px;font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75`}>FIELD HANDLERS</div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;padding:0 6px">${cat.fieldHandlers.map(v => dragChip(v, { kind: 'fh', v }, 'border:1px solid #EBDDB8;background:#FBF5E6'))}</div>`}
        </aside>

        <main style="flex:1;min-width:0;overflow:auto;padding:18px 24px 60px">
          <div style="display:flex;flex-wrap:wrap;gap:6px">
            ${scopes.map(x => html`<button onClick=${() => this.setState({ scope: x.id, preview: null }, () => this.changed())} style=${`display:flex;align-items:center;gap:7px;border:1px solid ${x.id === scope ? '#17181C' : '#E4E1D8'};background:${x.id === scope ? '#17181C' : '#fff'};color:${x.id === scope ? '#fff' : '#17181C'};border-radius:7px;padding:6px 10px;cursor:pointer;font-weight:500`}><span style=${`font:10.5px ${MONO};opacity:.7`}>${x.sub}</span>${x.label}</button>`)}
          </div>
          <div style="margin-top:20px;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap">
            <div style="font-size:18px;font-weight:600;letter-spacing:-0.01em">${scopeStep ? (isSql(scopeStep) ? 'Parameters of ' + scopeStep.name : isTransform(scopeStep) ? 'What ' + scopeStep.name + ' builds' : isStore(scopeStep) ? 'What ' + scopeStep.name + (scopeStep.method === 'DELETE' ? ' deletes' : ' stores') : 'What ' + scopeStep.name + ' sends') : respSel ? 'What the client gets · ' + respSel.name + ' (HTTP ' + statusText(respSel.rules, respSel.status) + ')' : 'What the client gets'}</div>
            <div style=${`font:11.5px ${MONO};color:#9A9CA2`}>${scopeStep ? (isSql(scopeStep) ? 'STEP_REQUEST · SQL · ' + scopeStep.target + ' · ' + (sqlParams(scopeStep.sql).map(p => ':' + p).join(' ') || 'no parameters') : isTransform(scopeStep) ? 'STEP_REQUEST · TRANSFORM → $.steps.' + scopeStep.name + '.body · no call' : 'STEP_REQUEST · ' + scopeStep.method + ' ' + scopeStep.target + scopeStep.path) : respSel ? 'FLOW_RESPONSE · response_name ' + respSel.name + ' · answered when ' + (f.errorHandler === 'RESPOND:' + respSel.name ? 'a failure reaches On failure (error_handler; $.error describes it) or ' : '') + 'a branch routes to Respond · ' + respSel.name : 'FLOW_RESPONSE'}</div>
          </div>
          <div style="margin-top:4px;font-size:12px;color:#6A6D75;max-width:640px;line-height:1.45">${scopeStep && isSql(scopeStep) ? html`Each rule sets one SQL parameter: target ${mono('$.id')} is bound to ${mono(':id')}. ` : ''}${scopeStep && isTransform(scopeStep) ? html`Each rule writes a field of this step's result${scopeStep.bodyTemplate ? html`; with a <b>body template</b> (Pipeline → step) the template is the result and these rules only feed its ${mono('${body.<field>}')} placeholders` : ''}. ` : ''}${scopeStep && scopeStep.bodyTemplate && !isSql(scopeStep) && !isStore(scopeStep) && !isTransform(scopeStep) ? html`This step sends its <b>body template</b> (Pipeline → step); BODY rules here only feed its ${mono('${body.<field>}')} placeholders, HEADER / QUERY / PATH rules apply as usual. ` : ''}${scopeStep && isStore(scopeStep) ? html`BODY ${mono('$.file')} ← the upload (${mono('$.request.files.<field>')}), optional BODY ${mono('$.contentType')}; a PATH rule fills a key variable ${mono('{name}')} (built-ins need none: ${(cat.storageKeyVariables || []).join(', ')}). ` : ''}Rules run top to bottom: value → default → lookup → converter → field handler → required check → write. Drop a field on a rule to replace its source, or a converter / lookup / handler to add it.</div>

          <div style="margin-top:16px;display:flex;flex-direction:column;gap:8px;max-width:880px">
            ${rules.map((r, i) => {
              const z = this.zone('rule-' + r.id, ruleAccept, d => (d.kind === 'conv' && !this.ro ? this.openConv({ id: r.id, conv: d.v, fromDrop: true }) : null, updRule(r.id, x => { if (d.kind === 'src' && x.em) { const w = (x.emWhere || []).find(c => !c.input); if (w) w.input = d.path; else x.emWhere = [...(x.emWhere || []), { field: '', input: d.path }]; } else if (d.kind === 'src' && x.type !== 'REMOVE') { x.source = d.path; x.constant = ''; if (x.type === 'COPY') x.target = copyTarget(d.path) || x.target; } if (x.type === 'COPY' || x.type === 'REMOVE') return; if (d.kind === 'em') useMap(x, d.v); if (d.kind === 'conv') x.conv = d.v; if (d.kind === 'lookup') x.lookup = d.v; if (d.kind === 'fh') x.fh = d.v; })));
              const res = resText(r, i); const set = k => e => { const v = e.currentTarget.value; updRule(r.id, x => { x[k] = v; }); };
              return html`
              <div ...${zoneProps(z)} style="position:relative;background:#fff;border:1px solid #E4E1D8;border-radius:9px;padding:9px 10px;display:flex;flex-direction:column;gap:7px">
                <div style="display:flex;align-items:center;gap:8px">
                  <span style=${`width:18px;text-align:right;font:11px ${MONO};color:#9A9CA2`}>${i + 1}</span>
                  <select value=${r.type} onChange=${e => { const v = e.currentTarget.value; updRule(r.id, x => { x.type = v; if (v === 'STATUS') { x.target = 'status'; return; } if (v === 'FILE') { x.target = 'file'; return; } if (v === 'REMOVE') { if (!x.target || x.target === 'status' || x.target === 'file') x.target = '$.field'; x.source = ''; x.constant = ''; x.def = ''; x.conv = ''; x.lookup = ''; x.fh = ''; x.em = ''; x.emWhere = []; x.emOut = ''; x.required = false; return; } if (v === 'COPY') { x.target = copyTarget(x.source) || '$.field'; x.constant = ''; x.def = ''; x.conv = ''; x.lookup = ''; x.fh = ''; x.em = ''; x.emWhere = []; x.emOut = ''; return; } if (v !== 'BODY' && x.target.startsWith('$.')) x.target = x.target.slice(2); if (v === 'BODY' && !x.target.startsWith('$')) x.target = '$.' + x.target; }); }} style=${`height:28px;border:1px solid #E4E1D8;border-radius:5px;background:#FAF9F6;font:600 10.5px ${MONO};padding:0 4px`}>
                    ${withType(types, r.type).map(o => html`<option value=${o}>${o}</option>`)}
                  </select>
                  <input class="inp" value=${r.type === 'STATUS' ? 'HTTP status (100-599)' : r.type === 'FILE' ? 'the file of the step (source $.steps.<step>)' : r.type === 'COPY' ? (copyTarget(r.source) || 'drop a body field: copied to the same place') : r.target} readOnly=${r.type === 'STATUS' || r.type === 'FILE' || r.type === 'COPY'} title=${r.type === 'FILE' ? 'Sends the file a step with body_codec fileCodec downloaded, with its Content-Type; BODY rules and the response handler do not apply' : r.type === 'STATUS' ? 'Sets the HTTP status of this response, e.g. from $.steps.<step>.status; wins over the fixed status' : r.type === 'REMOVE' ? 'Removed after every other rule: $.field (or $.items[*].field, $.items[type=\'X\'].field) in the body, or a header name (no $). On a step request a header REMOVE also drops the target system default header.' : r.type === 'COPY' ? 'Pass-through: copies the field unchanged to the same place in this body. Written before the other rules; a rule that reads the field (or a parent of it) remaps it, and then it is not copied' : r.type === 'BODY' ? 'Where the value goes: $.a.b, $.items[*].x, or only the items with these values: $.parties[role=\'X\' && country=\'SG\'].swift (an earlier rule must write the list)' : ''} onInput=${set('target')} style=${`flex:1;min-width:120px;height:28px;border:1px solid #E4E1D8;border-radius:5px;padding:0 8px;font:12px ${MONO};background:${r.type === 'STATUS' || r.type === 'FILE' || r.type === 'COPY' ? '#FAF9F6' : '#fff'};color:${r.type === 'STATUS' || r.type === 'FILE' || r.type === 'COPY' ? '#6A6D75' : 'inherit'}`}/>
                  <span style="color:#ADA99E">←</span>
                  ${r.em ? html`
                    <div style=${`flex:1.25;min-width:0;height:28px;display:flex;align-items:center;gap:6px;padding:0 4px 0 9px;border-radius:5px;background:oklch(0.96 0.025 25);font:11.5px ${MONO};color:oklch(0.42 0.13 25)`}>
                      <span class="hscroll" style="flex:1;min-width:0" title=${'Error map ' + r.em + ': field ' + (r.emOut || '?') + ' of the first entry matching the conditions below'}>error map ${r.em} → ${r.emOut || '?'}</span>
                      <button onClick=${() => updRule(r.id, x => { x.em = ''; x.emWhere = []; x.emOut = ''; })} title="Stop using the error map" style="border:0;background:none;color:oklch(0.5 0.1 25);cursor:pointer;font-size:13px;padding:0 3px">×</button>
                    </div>` : r.source ? html`
                    <div style=${`flex:1.25;min-width:0;height:28px;display:flex;align-items:center;gap:6px;padding:0 4px 0 9px;border-radius:5px;background:oklch(0.96 0.025 255);font:11.5px ${MONO};color:oklch(0.38 0.12 255)`}>
                      <span class="hscroll" style="flex:1;min-width:0" title=${r.source}>${r.source}</span>
                      <button onClick=${() => updRule(r.id, x => { x.source = ''; })} style="border:0;background:none;color:oklch(0.5 0.08 255);cursor:pointer;font-size:13px;padding:0 3px">×</button>
                    </div>` : html`
                    ${r.type === 'REMOVE' ? html`<div style=${`flex:1.25;min-width:0;height:28px;display:flex;align-items:center;padding:0 9px;border-radius:5px;background:oklch(0.96 0.02 25);font:11.5px ${MONO};color:oklch(0.45 0.12 25)`}>${String(r.target || '').startsWith('$') ? 'remove this body field' : 'remove this header'} · runs last</div>` : html`<input class="inp" value=${r.constant} onInput=${set('constant')} readOnly=${r.type === 'COPY'} placeholder=${r.type === 'COPY' ? 'drop a body field to pass through' : 'constant, or drop a field'} style=${`flex:1.25;min-width:0;height:28px;border:1px dashed #C9C6BC;border-radius:5px;padding:0 9px;font:11.5px ${MONO};background:#FAF9F6`}/>`}`}
                </div>
                ${r.em && this.renderErrorMapRule(r, updRule)}
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding-left:26px">
                  ${r.lookup && html`<span style=${`display:flex;align-items:center;gap:4px;padding:2px 3px 2px 7px;border-radius:5px;background:oklch(0.96 0.03 160);font:11px ${MONO};color:oklch(0.38 0.1 160)`}>lookup ${r.lookup}<button onClick=${() => updRule(r.id, x => { x.lookup = ''; })} style="border:0;background:none;color:inherit;cursor:pointer;padding:0 3px">×</button></span>`}
                  ${r.conv && html`<span style=${`display:flex;flex:0 1 auto;max-width:100%;min-width:0;align-items:center;gap:2px;padding:2px 3px;border-radius:5px;background:${s.convEdit && s.convEdit.id === r.id ? 'oklch(0.9 0.06 300)' : 'oklch(0.95 0.03 300)'};font:11px ${MONO};color:oklch(0.4 0.13 300)`}><button class="hscroll" title=${'Edit converter · ' + r.conv} onClick=${() => this.openConv(r)} style=${`border:0;background:transparent;font:11px ${MONO};color:inherit;cursor:pointer;padding:0 4px;max-width:340px`}>${convLabel(r.conv)} ✎</button><button class="ro-hide" onClick=${() => updRule(r.id, x => { x.conv = ''; })} style="border:0;background:none;color:inherit;cursor:pointer;padding:0 3px">×</button></span>`}
                  ${r.fh && html`<span style=${`display:flex;align-items:center;gap:4px;padding:2px 3px 2px 7px;border-radius:5px;background:#F6EDD5;font:11px ${MONO};color:#7A5B12`}>${r.fh}<button onClick=${() => updRule(r.id, x => { x.fh = ''; })} style="border:0;background:none;color:inherit;cursor:pointer;padding:0 3px">×</button></span>`}
                  ${r.type !== 'COPY' && r.type !== 'REMOVE' && html`<input class="inp" value=${r.def} onInput=${set('def')} placeholder="default" style=${`width:104px;height:24px;border:1px solid #EFEDE6;border-radius:5px;padding:0 7px;font:11px ${MONO};background:#FAF9F6`}/>`}
                  ${r.type !== 'REMOVE' && html`<button onClick=${() => updRule(r.id, x => { x.required = !x.required; })} style=${`height:24px;border:1px solid ${r.required ? '#17181C' : '#E4E1D8'};background:${r.required ? '#17181C' : '#fff'};color:${r.required ? '#fff' : '#9A9CA2'};border-radius:5px;padding:0 8px;font:11px ${MONO};cursor:pointer`}>required</button>`}
                  <span style="flex:1"></span>
                  <span class="hscroll" title=${res.t} style=${`font:11px ${MONO};color:${res.c};max-width:300px`}>${res.t}</span>
                  <button class="del" onClick=${() => this.ask(`Delete rule ${i + 1}?`, `${r.type} ${r.target || '(no target)'} ← ${r.em ? 'error map ' + r.em : r.source || (r.constant ? "'" + r.constant + "'" : '(nothing)')}. Nothing changes in the database until Save & reload.`, () => updRule(r.id, (x, list, idx) => { list.splice(idx, 1); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:14px;padding:0 4px">×</button>
                </div>
                ${r.conv && s.convEdit && s.convEdit.id === r.id && this.renderConvEditor(r, updRule)}
                ${z.active && html`<div style=${`position:absolute;inset:-4px;border:1.5px dashed ${C.in};border-radius:11px;background:oklch(0.56 0.13 255 / 0.04);pointer-events:none`}></div>`}
                ${z.over && html`<div style="position:absolute;inset:-4px;border-radius:11px;background:oklch(0.56 0.13 255 / 0.1);pointer-events:none"></div>`}
              </div>`;
            })}
            <div ...${zoneProps(newZone)} style=${`display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border:1.5px dashed ${nzBorder};background:${nzBg};border-radius:9px;color:#6A6D75;font-size:12px`}>
              <span>Drop a context field here to add a rule</span>
              <span style="display:flex;gap:6px">
                ${(s.cfg.errorMaps || []).length > 0 && html`<button class="ro-hide" onClick=${addMapRule} title=${'A rule whose value comes from an error map (' + s.cfg.errorMaps[0].code + '; drop another map on it to switch)'} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;font-weight:500">+ Error map rule</button>`}
                ${canRemove && html`<button class="ro-hide" onClick=${() => addRemove('$.field')} title="Remove a body field ($.x, $.items[*].x) or a header (its name) from what the other rules built; runs after them all. Or pick one under the live preview." style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;font-weight:500">+ Remove rule</button>`}
                <button class="ro-hide" onClick=${addConst} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px;font-weight:500">+ Constant rule</button>
              </span>
            </div>
          </div>
        </main>

        <aside style="width:360px;flex:none;background:#17181C;color:#E9E7E1;overflow:auto;padding:16px 18px 32px">
          <div style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#8E9097`}>LIVE PREVIEW · SAMPLE REQUEST</div>
          <div style=${`margin-top:12px;font:600 12px/1.5 ${MONO};color:oklch(0.78 0.13 50);word-break:break-all`}>${line}</div>
          <div style="margin-top:8px;display:flex;flex-direction:column;gap:2px">
            ${headers.map(h => html`<div style=${`font:11.5px/1.5 ${MONO};word-break:break-all`}><span style="color:#8E9097">${h.n}:</span> ${h.v}</div>`)}
          </div>
          <pre class="code-dark" style=${`margin:14px 0 0;padding:12px;border-radius:7px;background:#22242A;font:11.5px/1.55 ${MONO};white-space:pre-wrap;word-break:break-all;color:#E9E7E1;min-height:40px`}>${body ? hl(body, bodyLang) : (pv ? '' : 'running…')}</pre>
          ${removable.length > 0 && html`
            <details class="ro-hide" style="margin-top:10px">
              <summary style=${`cursor:pointer;font:600 10px ${MONO};letter-spacing:.08em;color:#8E9097`}>REMOVE A FIELD OR HEADER</summary>
              <div style="margin-top:6px;display:flex;flex-direction:column;gap:2px;max-height:260px;overflow:auto">
                ${removable.map(p => html`<div style=${`display:flex;align-items:center;gap:8px;font:11px/1.5 ${MONO};color:#C9CBD1`}>
                  <span class="hscroll" style="flex:1;min-width:0" title=${p}>${p.startsWith('$') ? p : 'header ' + p}</span>
                  <button onClick=${() => addRemove(p)} title=${'Add a REMOVE rule for ' + p} style="flex:none;border:1px solid #3A3C43;background:none;color:oklch(0.75 0.14 25);border-radius:4px;padding:0 6px;cursor:pointer;font:10.5px inherit">remove</button>
                </div>`)}
              </div>
            </details>`}
          ${pvErrs.length > 0 && html`<div style="margin-top:12px;display:flex;flex-direction:column;gap:6px">${pvErrs.map(e => html`<div style=${`font:11px/1.45 ${MONO};color:oklch(0.75 0.14 25)`}>${e}</div>`)}</div>`}
          <div style="margin-top:16px;font-size:11.5px;color:#8E9097;line-height:1.5">${note}</div>
          <details style="margin-top:18px" open=${stored !== undefined}>
            <summary style=${`cursor:pointer;font:600 10px ${MONO};letter-spacing:.08em;color:#8E9097`}>SAMPLE CONTEXT ${stored !== undefined ? '· EDITED' : '· GENERATED'}</summary>
            <div style="margin-top:8px;font-size:11.5px;color:#8E9097;line-height:1.5">${'{request: {headers, path, query, body}, steps: {name: {outcome, status, headers, body}}}'}. Kept in this tab only.</div>
            <textarea class="ro-ok" value=${sampleValue} onInput=${e => { const v = e.currentTarget.value; this.setState(st => ({ samples: { ...st.samples, [f.code]: v } }), () => this.changed()); }} rows="14" spellcheck="false" style=${`margin-top:8px;width:100%;border:1px solid #3A3C43;border-radius:7px;background:#22242A;color:#E9E7E1;padding:10px;font:11px/1.5 ${MONO};resize:vertical`}></textarea>
            ${stored !== undefined && html`<button onClick=${() => this.ask('Reset the sample context?', 'Your edits to the sample are thrown away and a generated sample is used again.', () => this.setState(st => { const n = { ...st.samples }; delete n[f.code]; return { samples: n }; }, () => this.changed()), 'Reset')} style="margin-top:6px;border:1px solid #3A3C43;background:none;color:#C9CBD1;border-radius:6px;padding:5px 10px;cursor:pointer;font-size:12px">Regenerate from rules</button>`}
          </details>
        </aside>
      </div>`;
  }

  /** The conditions and output field of an error map rule (under its row in Mapping). */
  renderErrorMapRule(r, updRule) {
    const map = (this.state.cfg.errorMaps || []).find(m => m.code === r.em);
    const fields = map ? emInfo(map.text).fields : [];
    const opts = v => [...(v && !fields.includes(v) ? [v] : []), ...fields];
    const sel = (value, onChange, title) => html`<select value=${value} title=${title} onChange=${e => onChange(e.currentTarget.value)} style=${`height:24px;border:1px solid #E4E1D8;border-radius:5px;background:#fff;font:11px ${MONO};padding:0 4px;max-width:180px`}>
      <option value="">— field</option>${opts(value).map(k => html`<option value=${k}>${k}${fields.includes(k) ? '' : ' (not in the map)'}</option>`)}</select>`;
    const where = r.emWhere || [];
    const setW = (j, k, v) => updRule(r.id, x => { x.emWhere = (x.emWhere || []).map((w, n) => (n === j ? { ...w, [k]: v } : w)); });
    return html`
      <div style="margin-left:26px;padding:8px 10px;border:1px solid oklch(0.9 0.04 25);background:oklch(0.985 0.008 25);border-radius:7px;display:flex;flex-direction:column;gap:6px">
        ${!map && html`<div style=${`font:11px ${MONO};color:oklch(0.5 0.18 25)`}>Error map ${r.em} does not exist (Error maps screen).</div>`}
        ${where.map((w, j) => html`
          <div style="display:flex;align-items:center;gap:6px">
            <span style=${`width:42px;font:600 10px ${MONO};color:#9A9CA2;letter-spacing:.04em`}>${j === 0 ? 'WHERE' : 'AND'}</span>
            ${sel(w.field, v => setW(j, 'field', v), 'A field of the map entries')}
            <select value=${w.template ? 'template' : 'equals'} onChange=${e => setW(j, 'template', e.currentTarget.value === 'template')} title="equals: the entry's field must be the same text. matches template: the entry's field is a template, each {name} in it matches any text (e.g. a message with an application number in it)" style=${`height:24px;border:1px solid #E4E1D8;border-radius:5px;background:${w.template ? 'oklch(0.96 0.03 300)' : '#fff'};font:11px ${MONO};padding:0 4px`}>
              <option value="equals">=</option><option value="template">matches template</option>
            </select>
            <input class="inp" value=${w.input} onInput=${e => setW(j, 'input', e.currentTarget.value)} placeholder="$.steps.x.body.errorCode, or a constant (drop a field)" title="Starts with $. : read from the context (request, steps, error). Anything else: compared as text"
              style=${`flex:1;min-width:0;height:24px;border:1px ${/^\$\./.test(w.input.trim()) ? 'solid #E4E1D8' : 'dashed #C9C6BC'};border-radius:5px;padding:0 7px;font:11px ${MONO};background:${/^\$\./.test(w.input.trim()) ? 'oklch(0.97 0.02 255)' : '#fff'}`}/>
            <button class="ro-hide" onClick=${() => updRule(r.id, x => { x.emWhere = x.emWhere.filter((_, n) => n !== j); })} title="Remove this condition" style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:13px;padding:0 3px">×</button>
          </div>`)}
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
          <span style=${`width:42px;font:600 10px ${MONO};color:#9A9CA2;letter-spacing:.04em`}>TAKE</span>
          ${sel(r.emOut, v => updRule(r.id, x => { x.emOut = v; }), 'The field of the matching entry that becomes the value')}
          <label title="Which of several matching entries to take: 0 = the first (the best match: most fixed template text, then map order), 1 = the next, … No entry at that index → the default below. The call's log (Audit trail → Logs) shows how many matched." style=${`display:flex;align-items:center;gap:4px;font:11px ${MONO};color:#3E4047`}>index
            <input class="inp" value=${r.emIndex || ''} placeholder="0" inputmode="numeric" onInput=${e => { const v = e.currentTarget.value.replace(/\D/g, ''); updRule(r.id, x => { x.emIndex = v; }); }} style=${`width:44px;height:24px;border:1px solid #E4E1D8;border-radius:5px;padding:0 6px;font:11px ${MONO};background:#fff`}/></label>
          ${where.some(w => w.template) && html`<label title="Replace each {name} in the output with the text the template conditions captured under the same name" style=${`display:flex;align-items:center;gap:4px;font:11px ${MONO};color:#3E4047;cursor:pointer`}><input type="checkbox" checked=${!!r.emFill} onChange=${e => { const v = e.currentTarget.checked; updRule(r.id, x => { x.emFill = v; }); }} style="margin:0;accent-color:#17181C"/>fill {placeholders}</label>`}
          <button class="ro-hide" onClick=${() => updRule(r.id, x => { x.emWhere = [...(x.emWhere || []), { field: '', input: '' }]; })} style="border:1px dashed #C9C6BC;background:none;border-radius:5px;padding:2px 8px;cursor:pointer;font-size:11px;color:#6A6D75">+ condition</button>
          <span style="font-size:11px;color:#9A9CA2">${where.some(w => w.template) ? 'Entries where every condition holds, ordered by fixed template text (most first), then map order; index picks one. No entry → the default below.' : 'Entries where every condition is equal (compared as text), in map order; index picks one (0 = first). No entry → the default below.'} The lookup is logged: Audit trail → Logs.</span>
        </div>
      </div>`;
  }

  // ---------- assistant ----------
  async toggleAssistant() {
    const a = this.state.assistant || { open: false, messages: [], input: '', streaming: false, status: null };
    this.setState({ assistant: { ...a, open: !a.open } });
    if (!a.open) { // refresh on every open: the server may have been restarted with new settings
      try { const r = await this.api('GET', 'assistant'); this.setAssistant(x => { x.status = r.status === 200 ? r.json : { configured: false }; }); } catch (e) { /* api() */ }
    }
    setTimeout(() => { const el = document.getElementById('assistant-input'); if (el) el.focus(); }, 50);
  }
  setAssistant(fn) { this.setState(s => { const a = { ...(s.assistant || {}) }; a.messages = (a.messages || []).map(m => ({ ...m })); fn(a); return { assistant: a }; }); }

  assistantContext() {
    const s = this.state; const f = s.screen === 'flow' && s.cfg ? s.cfg.flows[s.cur] : null;
    const problems = f ? this.flowProblems(f) : s.problems;
    return { screen: s.screen, tab: f ? s.tab : null, flowCode: f ? f.code : null,
      flow: f ? toApi({ flows: [f], targets: [], lookups: {}, schemas: [] }).flows[0] : null,
      unsaved: !!this.dirty(), problems: (problems || []).slice(0, 30) };
  }

  async askAssistant(text) {
    const q = (text || '').trim(); const a = this.state.assistant;
    if (!q || a.streaming) return;
    const history = [...a.messages.filter(m => !m.error), { role: 'user', content: q }];
    this.setAssistant(x => { x.messages.push({ role: 'user', content: q }, { role: 'assistant', content: '', pending: true }); x.input = ''; x.streaming = true; });
    const ctrl = new AbortController(); this.assistantAbort = ctrl;
    const finish = fn => this.setAssistant(x => { const last = x.messages[x.messages.length - 1]; fn(last, x); last.pending = false; x.streaming = false; });
    try {
      const r = await fetch('api/assistant/chat', { method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream', 'X-Admin-Token': this.state.token },
        body: JSON.stringify({ messages: history.map(m => ({ role: m.role, content: m.content })), context: this.assistantContext() }) });
      if (r.status === 401) { finish(l => { l.error = true; l.content = 'The admin token was rejected.'; }); return; }
      if (!r.ok || !r.body) { finish(l => { l.error = true; l.content = 'HTTP ' + r.status; }); return; }
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
          let ev = 'message', data = '';
          chunk.split('\n').forEach(line => { if (line.startsWith('event:')) ev = line.slice(6).trim(); else if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, ''); });
          let payload = {}; try { payload = JSON.parse(data || '{}'); } catch (e) { /* ignore */ }
          if (ev === 'delta') this.setAssistant(x => { const l = x.messages[x.messages.length - 1]; l.content += payload.text || ''; l.pending = false; });
          else if (ev === 'error') finish(l => { l.error = true; l.content = (l.content ? l.content + '\n\n' : '') + payload.message; });
          else if (ev === 'done') finish(l => { l.usage = payload.usage; });
        }
        const el = document.getElementById('assistant-log'); if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight;
      }
      finish(() => {});
    } catch (e) {
      finish(l => { if (e.name === 'AbortError') { l.content += (l.content ? '\n\n' : '') + '_Stopped._'; } else { l.error = true; l.content = 'Could not reach the gateway: ' + e.message; } });
    }
  }

  onAssistantClick(e) {
    const nav = e.target.closest('[data-nav]');
    if (nav) {
      e.preventDefault();
      const parts = nav.getAttribute('data-nav').replace(/^studio:/, '').split('/');
      if (parts[0] === 'flow') {
        const i = this.state.cfg.flows.findIndex(f => f.code === parts[1]);
        if (i >= 0) this.setState({ screen: 'flow', cur: i, tab: ['pipeline', 'mapping', 'schemas', 'tests', 'rows'].includes(parts[2]) ? parts[2] : 'pipeline', sel: { kind: 'flow' }, scope: 'resp', preview: null }, () => this.changed());
      } else if (['flows', 'targets', 'lookups', 'schemas', 'errormaps'].includes(parts[0])) this.setState({ screen: parts[0] });
      return;
    }
    const copy = e.target.closest('[data-copy]');
    if (copy) { const code = copy.parentElement.querySelector('code'); try { navigator.clipboard.writeText(code.textContent); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1200); } catch (err) { /* no clipboard */ } }
  }

  renderAssistant() {
    const s = this.state; const a = s.assistant; const st = a.status;
    const f = s.screen === 'flow' ? s.cfg.flows[s.cur] : null;
    const suggestions = [
      ...(f ? ['Explain the flow ' + f.code + ' step by step'] : []),
      ...(f && this.flowProblems(f).length ? ['How do I fix the problems in ' + f.code + '?'] : []),
      'How do I set up and run this project locally?',
      'Walk me through creating a new flow in Studio',
      'How do I write a custom class (handler) and use it?',
      'How do I generate a unit test document for a flow?',
      'What does each menu in Gateway Studio do?'
    ];
    const send = () => this.askAssistant(a.input);
    return html`
      <aside style="position:fixed;top:52px;right:0;bottom:0;width:min(460px,100vw);background:#fff;border-left:1px solid #E4E1D8;box-shadow:-12px 0 40px rgba(23,24,28,.12);display:flex;flex-direction:column;z-index:20">
        <div style="display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid #EFEDE6">
          <div style=${`width:24px;height:24px;border-radius:6px;background:${C.call};display:grid;place-items:center;font:600 12px ${MONO};color:#17181C`}>?</div>
          <div style="flex:1;min-width:0">
            <div style="font-weight:600">Project assistant</div>
            <div style=${`font:10.5px ${MONO};color:#9A9CA2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis`}>${st ? (st.configured ? st.model + ' · ' + st.baseUrl : 'not configured') : 'connecting…'}</div>
          </div>
          ${a.messages.length > 0 && html`<button class="btn-line" disabled=${a.streaming} onClick=${() => this.ask('Clear the conversation?', `All ${a.messages.length} message(s) are removed; the assistant starts fresh.`, () => this.setAssistant(x => { x.messages = []; }), 'Clear')} style="border:1px solid #E4E1D8;background:#fff;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:12px">New chat</button>`}
          <button class="x" onClick=${() => this.setAssistant(x => { x.open = false; })} style="border:0;background:none;color:#9A9CA2;cursor:pointer;font-size:18px">×</button>
        </div>
        <div id="assistant-log" onClick=${e => this.onAssistantClick(e)} style="flex:1;min-height:0;overflow:auto;padding:14px;display:flex;flex-direction:column;gap:12px">
          ${st && !st.configured && html`<div style="padding:12px;border:1px solid oklch(0.85 0.08 75);background:oklch(0.97 0.03 85);border-radius:8px;font-size:12.5px;line-height:1.5;color:oklch(0.42 0.1 70)">The assistant needs an AI endpoint. Put <code>AI_AUTH_KEY</code> (and <code>AI_BASE_URL</code>, <code>AI_MODEL</code>) in the project's <code>.env</code> file (see <code>.env.example</code>), then restart the gateway.</div>`}
          ${a.messages.length === 0 && html`
            <div style="font-size:12.5px;color:#6A6D75;line-height:1.5">Ask anything about this project: setting it up, building flows in Studio, custom classes, testing, configuration, troubleshooting. Answers come from the project's documentation and this gateway's live configuration${f ? ', including the open flow ' : ''}${f && html`<code>${f.code}</code>`}.</div>
            <div style="display:flex;flex-direction:column;gap:6px">
              ${suggestions.map(q => html`<button class="btn-line" onClick=${() => this.askAssistant(q)} disabled=${st && !st.configured} style="text-align:left;border:1px solid #E4E1D8;background:#FAF9F6;border-radius:8px;padding:8px 10px;cursor:pointer;font-size:12.5px">${q}</button>`)}
            </div>`}
          ${a.messages.map(m => m.role === 'user'
            ? html`<div style="align-self:flex-end;max-width:85%;background:#17181C;color:#fff;border-radius:12px 12px 2px 12px;padding:8px 12px;font-size:13px;line-height:1.45;white-space:pre-wrap">${m.content}</div>`
            : html`<div class="md" style=${`align-self:stretch;font-size:13px;line-height:1.55;color:${m.error ? 'oklch(0.48 0.17 25)' : '#17181C'}`}>
                ${m.pending && !m.content ? html`<span style="color:#9A9CA2">Thinking…</span>` : html`<div dangerouslySetInnerHTML=${{ __html: md(m.content) }}></div>`}
              </div>`)}
        </div>
        <div style="border-top:1px solid #EFEDE6;padding:10px 12px;display:flex;gap:8px;align-items:flex-end">
          <textarea id="assistant-input" class="inp ro-ok" rows="2" value=${a.input} disabled=${st && !st.configured}
            onInput=${e => { const v = e.currentTarget.value; this.setAssistant(x => { x.input = v; }); }}
            onKeyDown=${e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
            placeholder="Ask about setup, flows, custom classes… (Enter to send)" style="flex:1;resize:none;border:1px solid #E4E1D8;border-radius:8px;padding:8px 10px;font-size:13px;line-height:1.4;background:#FAF9F6;max-height:160px"></textarea>
          ${a.streaming
            ? html`<button class="btn-line" onClick=${() => this.assistantAbort && this.assistantAbort.abort()} style="border:1px solid #E4E1D8;background:#fff;border-radius:8px;padding:9px 12px;cursor:pointer;font-weight:500">Stop</button>`
            : html`<button class="btn-acc" onClick=${send} disabled=${!a.input.trim() || (st && !st.configured)} style=${`border:0;background:${C.call};color:#17181C;border-radius:8px;padding:9px 14px;cursor:pointer;font-weight:600`}>Send</button>`}
        </div>
      </aside>`;
  }

  // ---------- unit tests ----------
  testsOf(f) { return (this.state.tests || {})[f.code] || { cases: [], run: null, opts: { audit: true, logs: true } }; }
  setTests(f, fn) { this.setState(s => { const all = { ...(s.tests || {}) }; const t = clone(all[f.code] || { cases: [], run: null, opts: { audit: true, logs: true } }); fn(t); all[f.code] = t; return { tests: all }; }); }

  async generateTests(f) {
    this.setTests(f, t => { t.loading = true; t.error = ''; });
    try {
      const r = await this.api('GET', 'tests/' + encodeURIComponent(f.code) + '/cases');
      if (r.status !== 200) { this.setTests(f, t => { t.loading = false; t.error = (r.json.errors || ['HTTP ' + r.status]).join('; '); }); return; }
      this.setTests(f, t => {
        t.loading = false; t.run = null;
        t.cases = r.json.cases.map(c => ({ id: uid('t'), enabled: true, open: false, name: c.name, description: str(c.description), method: c.method, path: c.path,
          query: pretty(c.query || {}), headers: pretty(c.headers || {}), body: c.body == null ? '' : pretty(c.body), expected: str(c.expectedStatus) }));
      });
    } catch (e) { /* shown by api() */ }
  }

  async runTests(f) {
    const t = this.testsOf(f); const chosen = t.cases.filter(c => c.enabled);
    let cases;
    try {
      cases = chosen.map(c => ({ name: c.name, description: c.description, method: c.method, path: c.path,
        query: c.query.trim() ? JSON.parse(c.query) : {}, headers: c.headers.trim() ? JSON.parse(c.headers) : {},
        body: c.body.trim() ? JSON.parse(c.body) : null, expectedStatus: int(c.expected) }));
    } catch (e) { this.setTests(f, x => { x.error = 'Fix the JSON of the cases first: ' + e.message; }); return; }
    this.setTests(f, x => { x.running = true; x.error = ''; });
    try {
      const r = await this.api('POST', 'tests/' + encodeURIComponent(f.code) + '/runs', { cases });
      this.setTests(f, x => {
        x.running = false;
        if (r.status !== 200) { x.error = (r.json.errors || ['HTTP ' + r.status]).join('; '); return; }
        x.run = r.json; x.runCaseIds = chosen.map(c => c.id); x.openResult = null;
      });
    } catch (e) { this.setTests(f, x => { x.running = false; }); }
  }

  /** Saves the file a Studio API answers with; returns the error message, or null. */
  async download(path, fallbackName) {
    const r = await fetch(path, { headers: { 'X-Admin-Token': this.state.token } });
    if (!r.ok) { let m = 'HTTP ' + r.status; try { m = (await r.json()).errors.join('; '); } catch (e) { /* not JSON */ } return m; }
    const cd = r.headers.get('Content-Disposition') || ''; const m = /filename="?([^";]+)"?/.exec(cd);
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a'); a.href = url; a.download = m ? m[1] : fallbackName; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return null;
  }

  async downloadReport(f, format) {
    const t = this.testsOf(f);
    const qs = 'format=' + format + '&audit=' + t.opts.audit + '&logs=' + t.opts.logs;
    const err = await this.download('api/tests/runs/' + t.run.runId + '/report?' + qs, 'unit-test.' + format);
    if (err) this.setTests(f, x => { x.error = err; });
  }

  /** The API specification (from the live API description) of the given flows, or of all flows when codes is empty. */
  async downloadSpec(codes, format) {
    const key = codes.join(',') + ':' + format;
    if (this.state.specBusy) return;
    this.setState({ specBusy: key });
    try {
      const qs = codes.length ? '&flows=' + codes.map(encodeURIComponent).join(',') : '';
      return await this.download('api/tests/spec?format=' + format + qs, 'api-spec.' + format);
    } catch (e) {
      return 'Could not reach the gateway: ' + e.message;
    } finally {
      this.setState({ specBusy: null });
    }
  }

  async downloadFlowSpec(code, format) {
    const err = await this.downloadSpec([code], format);
    if (err) this.setState({ toast: { status: 'API spec', color: 'oklch(0.72 0.15 25)', body: err, note: 'The specification is built from the live (saved) configuration.' } });
  }

  /** The specification dialog: which applications and endpoints go into the document, and in which format. */
  openSpecModal(format) {
    const picked = {};
    this.state.cfg.flows.forEach(f => { if (f.enabled) picked[f.code] = true; });
    this.setState({ specModal: { format, picked, order: this.specOrder(), error: '' } });
  }

  /** The default order of the document: applications by code, their endpoints by path, then method. */
  specOrder() {
    const byPath = (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method);
    return this.appSections().filter(sec => sec.flows.length)
      .map(sec => ({ code: sec.app.code, flows: sec.flows.map(x => x.f).sort(byPath).map(f => f.code) }));
  }

  async generateSpec() {
    const m = this.state.specModal; const enabled = new Set(this.state.cfg.flows.filter(f => f.enabled).map(f => f.code));
    // in the order shown: the document follows it
    const codes = m.order.flatMap(g => g.flows).filter(c => enabled.has(c) && m.picked[c]);
    if (!codes.length) { this.setState({ specModal: { ...m, error: 'Choose at least one endpoint.' } }); return; }
    const err = await this.downloadSpec(codes, m.format);
    if (!this.state.specModal) return;
    if (err) this.setState({ specModal: { ...this.state.specModal, error: err } });
    else this.setState({ specModal: null });
  }

  renderSpecModal() {
    const s = this.state; const m = s.specModal; const busy = !!s.specBusy; const base = s.catalog.apiBasePath;
    const set = patch => this.setState({ specModal: { ...m, ...patch, error: '' } });
    const pick = (codes, on) => { const p = { ...m.picked }; codes.forEach(c => { if (on) p[c] = true; else delete p[c]; }); set({ picked: p }); };
    const close = () => { if (!busy) this.setState({ specModal: null }); };
    const byCode = {}; s.cfg.flows.forEach(f => { byCode[f.code] = f; });
    const appsByCode = {}; this.appSections().forEach(sec => { appsByCode[sec.app.code] = sec.app; });
    const live = s.cfg.flows.filter(f => f.enabled);
    const chosen = live.filter(f => m.picked[f.code]).length;
    const FORMATS = [['docx', 'Word'], ['pdf', 'PDF'], ['md', 'Markdown']];
    const label = (FORMATS.find(x => x[0] === m.format) || FORMATS[0])[1];
    const box = (checked, mixed, onChange, disabled) => html`<input type="checkbox" class="ro-ok" checked=${checked} disabled=${disabled || busy}
      ref=${el => { if (el) el.indeterminate = mixed; }} onChange=${onChange} onClick=${e => e.stopPropagation()} style="margin:0;flex:none;accent-color:#17181C;cursor:pointer"/>`;
    const link = (text, go) => html`<button class="ro-ok" disabled=${busy} onClick=${go} style="border:0;background:none;padding:0;color:oklch(0.55 0.16 42);cursor:pointer;font-size:12px">${text}</button>`;
    // reordering: drag a row by its handle, or ↑ / ↓; applications among applications, endpoints within theirs
    const mv = (arr, i, j) => { const a = [...arr]; const [x] = a.splice(i, 1); a.splice(j, 0, x); return a; };
    const moveApp = (i, j) => { if (j >= 0 && j < m.order.length && i !== j) set({ order: mv(m.order, i, j) }); };
    const moveFlow = (g, i, j) => { const fl = m.order[g].flows; if (j >= 0 && j < fl.length && i !== j) set({ order: m.order.map((x, k) => (k === g ? { ...x, flows: mv(fl, i, j) } : x)) }); };
    const drag = this.specDrag || (this.specDrag = {});
    const dnd = (kind, g, i) => ({
      draggable: !busy,
      onDragStart: e => { drag.cur = { kind, g, i }; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', kind); },
      onDragOver: e => { const d = drag.cur; if (d && d.kind === kind && (kind === 'app' || d.g === g)) e.preventDefault(); },
      onDrop: e => { const d = drag.cur; drag.cur = null; if (!d || d.kind !== kind) return; e.preventDefault(); if (kind === 'app') moveApp(d.i, g); else if (d.g === g) moveFlow(g, d.i, i); },
      onDragEnd: () => { drag.cur = null; },
    });
    const handle = html`<span title="Drag to reorder" style="flex:none;color:#B5B2A8;cursor:grab;font-size:13px;line-height:1;user-select:none">⠿</span>`;
    const arrows = (up, down, first, last) => html`<span style="display:flex;gap:2px;flex:none">${[['↑', up, first, 'Move up'], ['↓', down, last, 'Move down']].map(([t, go, off, tip]) => html`
      <button class="btn-line ro-ok" title=${tip} disabled=${busy || off} onClick=${e => { e.preventDefault(); e.stopPropagation(); go(); }}
        style="width:22px;height:20px;padding:0;border:1px solid #E4E1D8;background:#fff;border-radius:5px;cursor:pointer;font-size:11px;line-height:1">${t}</button>`)}</span>`;
    return html`
      <div onClick=${close} style="position:fixed;inset:0;z-index:50;background:rgba(23,24,28,.45);display:grid;place-items:center;padding:16px">
        <div role="dialog" aria-modal="true" aria-labelledby="spec-title" onClick=${e => e.stopPropagation()} onKeyDown=${e => { if (e.key === 'Escape') close(); }}
          style="width:min(640px,100%);max-height:min(720px,calc(100vh - 32px));display:flex;flex-direction:column;background:#fff;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.3);overflow:hidden">
          <div id="spec-title" style="padding:18px 20px 4px;font-size:15px;font-weight:600">API specification</div>
          <div style="padding:6px 20px 0;font-size:12px;color:#6A6D75;line-height:1.5">Choose the applications and endpoints that go into the document, and their order (drag a row, or ↑ / ↓): the document follows it, with a table of contents. It is built from the live (saved) configuration; disabled flows are not live, so they cannot be included.</div>
          <div style="padding:14px 20px 0;display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span style="font-size:12px;font-weight:500">Format</span>
            <span style="display:flex;border:1px solid #E4E1D8;border-radius:6px;overflow:hidden">${FORMATS.map(([fmt, text]) => html`<button class="ro-ok" disabled=${busy} onClick=${() => set({ format: fmt })}
              style=${`border:0;padding:5px 12px;cursor:pointer;font:600 11.5px ${MONO};background:${m.format === fmt ? '#17181C' : '#fff'};color:${m.format === fmt ? '#fff' : '#6A6D75'}`}>${text}</button>`)}</span>
            <span style="flex:1"></span>
            ${link('Reset order', () => set({ order: this.specOrder() }))}<span style="color:#C9C6BD">·</span>${link('All', () => pick(live.map(f => f.code), true))}<span style="color:#C9C6BD">·</span>${link('None', () => set({ picked: {} }))}
          </div>
          <div style="margin:12px 20px 0;border:1px solid #E4E1D8;border-radius:8px;overflow:auto;min-height:0;flex:1">
            ${m.order.map((grp, g) => {
              const app = appsByCode[grp.code] || { code: grp.code, name: '' };
              const flows = grp.flows.map(c => byCode[c]).filter(Boolean);
              const codes = flows.filter(f => f.enabled).map(f => f.code);
              const n = codes.filter(c => m.picked[c]).length;
              // the numbers the document will use: only what is ticked counts
              const gn = n ? m.order.slice(0, g + 1).filter(x => x.flows.some(c => byCode[c] && byCode[c].enabled && m.picked[c])).length : 0;
              let en = 0; const num = f => (gn && f.enabled && m.picked[f.code] ? gn + '.' + (++en) : '–');
              return html`
              <div style="border-bottom:1px solid #EFEDE6">
                <div ...${dnd('app', g, g)} style="display:flex;align-items:center;gap:9px;padding:8px 12px;background:#FAF9F6">
                  ${handle}
                  <label style="display:flex;align-items:center;gap:9px;flex:1;min-width:0;cursor:pointer">
                    ${box(codes.length > 0 && n === codes.length, n > 0 && n < codes.length, e => pick(codes, e.currentTarget.checked), !codes.length)}
                    <span style=${`font:11px ${MONO};color:#9A9CA2;flex:none;min-width:14px`}>${gn ? gn + '.' : '–'}</span>
                    <span style=${`font:600 12px ${MONO}`}>${app.code}</span>
                    ${app.name && html`<span style="font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${app.name}</span>`}
                    <span style="flex:1"></span>
                    <span style=${`font:11px ${MONO};color:#9A9CA2;flex:none`}>${n} of ${codes.length}</span>
                  </label>
                  ${arrows(() => moveApp(g, g - 1), () => moveApp(g, g + 1), g === 0, g === m.order.length - 1)}
                </div>
                ${flows.map((f, i) => html`
                <div ...${dnd('flow', g, i)} title=${f.enabled ? '' : 'Disabled: not live, so not in the specification'} style=${`display:flex;align-items:center;gap:9px;padding:6px 12px 6px 22px;border-top:1px solid #F3F1EC;opacity:${f.enabled ? 1 : 0.5}`}>
                  ${handle}
                  <label style=${`display:flex;align-items:center;gap:9px;flex:1;min-width:0;cursor:${f.enabled ? 'pointer' : 'default'}`}>
                    ${box(!!m.picked[f.code], false, e => pick([f.code], e.currentTarget.checked), !f.enabled)}
                    <span style=${`font:11px ${MONO};color:#9A9CA2;flex:none;min-width:28px`}>${num(f)}</span>
                    <span style=${`width:44px;text-align:center;flex:none;font:600 9.5px ${MONO};color:#fff;background:${MC[f.method] || '#555'};padding:2px 0;border-radius:4px`}>${f.method}</span>
                    <span style=${`font:12px ${MONO};overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0`}>${base}${f.path}</span>
                    <span style="flex:1"></span>
                    <span style=${`font:11px ${MONO};color:#6A6D75;white-space:nowrap`}>${f.enabled ? f.code : 'disabled'}</span>
                  </label>
                  ${arrows(() => moveFlow(g, i, i - 1), () => moveFlow(g, i, i + 1), i === 0, i === flows.length - 1)}
                </div>`)}
              </div>`;
            })}
          </div>
          ${m.error && html`<div style=${`padding:10px 20px 0;font:11.5px ${MONO};color:${C.err}`}>${m.error}</div>`}
          <div style="padding:14px 20px 18px;display:flex;align-items:center;justify-content:flex-end;gap:8px">
            <span style=${`margin-right:auto;font:11.5px ${MONO};color:#6A6D75`}>${chosen} of ${live.length} endpoint${live.length === 1 ? '' : 's'}</span>
            <button class="btn-line" disabled=${busy} onClick=${close} style="border:1px solid #E4E1D8;background:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:500">Cancel</button>
            <button id="spec-ok" class="btn-dark" disabled=${busy || !chosen} onClick=${() => this.generateSpec()} style=${`display:flex;align-items:center;gap:8px;border:0;background:#17181C;color:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:600${busy ? ';opacity:1' : ''}`}>
              ${busy && html`<span class="spin"></span>`}${busy ? 'Generating ' + label + '…' : 'Generate ' + label}</button>
          </div>
        </div>
      </div>`;
  }

  /** Read-only overview of the fields a flow takes and gives, and of what each external call sends and receives. */
  renderSchemasTab(f) {
    const blocks = flowOverview(f, { texts: SCHEMA_TEXT, isExternal: st => !isSql(st) && !isStore(st) && !isTransform(st) && !isCondition(st) });
    const accent = b => (b.key === 'request' ? C.in : b.key === 'response' || b.key.startsWith('resp:') ? C.out : C.call);
    const toMap = scope => this.setState({ tab: 'mapping', scope, preview: null }, () => this.changed());
    const source = src => {
      const style = `font:600 10.5px ${MONO};padding:2px 7px;border-radius:4px;white-space:nowrap;border:0;background:#EFEDE6;color:#3E4047`;
      if (src.schema) return html`<button class="btn-line" title="Open this schema" onClick=${() => this.openSchema(src.schema)} style=${style + ';cursor:pointer'}>${src.label} →</button>`;
      if (src.scope) return html`<button class="btn-line" title="Open this mapping" onClick=${() => toMap(src.scope)} style=${style + ';cursor:pointer'}>${src.label} →</button>`;
      return html`<span style=${style}>${src.label}</span>`;
    };
    // why a column lists no fields, in its own terms
    const empty = col => (col.params.length ? 'No body fields.'
      : col.source.schema ? 'The schema declares no fields (e.g. a single value, a list of values or a free-form object).'
      : col.source.label === 'response example' ? 'The example has no fields.'
      : col.source.label === 'mapping rules' ? 'No rules write body fields (or one rule passes a whole body through).'
      : 'Nothing in the flow reads a field of it.');
    const rows = (fields, depth) => fields.map(fd => html`
      <div title=${fd.notes} style=${`display:grid;grid-template-columns:minmax(0,1fr) auto 18px;gap:10px;padding:2px 0 2px ${depth * 14}px;font:11.5px ${MONO};border-bottom:1px dashed #EFEDE6`}>
        <span style=${`overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:${fd.name === '…' ? '#9A9CA2' : '#17181C'}`}>${fd.name}${fd.notes && fd.name !== '…' ? html`<span style="color:#B5B3AB"> ⓘ</span>` : ''}</span>
        <span style="color:#6A6D75">${fd.type}</span>
        <span style=${`color:${fd.required ? 'oklch(0.5 0.15 25)' : '#9A9CA2'};text-align:right`}>${fd.required === null ? '' : fd.required ? 'M' : 'O'}</span>
      </div>
      ${rows(fd.children, depth + 1)}`);
    const column = col => html`
      <div style="flex:1;min-width:280px;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;align-items:center;gap:8px">
          <span style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75;text-transform:uppercase`}>${col.heading}</span>
          ${source(col.source)}
        </div>
        ${col.params.map(p => html`<div style=${`font:11px ${MONO};color:#6A6D75`}><b style="font-weight:600;color:#3E4047">${p.type}</b> ${p.names.join(', ')}</div>`)}
        ${col.shape.problem && html`<div style="font-size:12px;color:oklch(0.5 0.18 25)">${col.shape.problem}</div>`}
        ${col.shape.note && html`<div style="font-size:12px;color:#6A6D75">${col.shape.note}</div>`}
        ${!col.shape.problem && !col.shape.note && (col.shape.options.every(o => !o.fields.length && !o.problem)
          ? html`<div style="font-size:12px;color:#9A9CA2">${empty(col)}</div>`
          : html`<div style="display:flex;gap:14px;flex-wrap:wrap">${col.shape.options.map((o, i) => html`
              <div style="flex:1;min-width:220px">
                ${o.label && html`<div style=${`font:600 11px ${MONO};color:${C.in};margin-bottom:3px`}>${col.shape.options.length > 1 && !/^Option \d+$/.test(o.label) ? 'option ' + (i + 1) + ' · ' : ''}${o.label}</div>`}
                ${o.problem && html`<div style="font-size:12px;color:oklch(0.5 0.18 25)">${o.problem}</div>`}
                ${rows(o.fields, 0)}
              </div>`)}</div>`)}
      </div>`;
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:22px 28px 60px">
        <div style="max-width:1100px;margin:0 auto;display:flex;flex-direction:column;gap:14px">
          <div>
            <div style="font-size:18px;font-weight:600;letter-spacing:-0.01em">Schemas</div>
            <div style="font-size:12.5px;color:#6A6D75;margin-top:4px">The fields this flow takes and gives, and what each external call sends and receives, in pipeline order. Read-only; follows unsaved edits. Hover a field marked ⓘ for its description.</div>
          </div>
          ${blocks.map(b => html`
            <div style=${`background:#fff;border:1px solid #E4E1D8;border-left:3px solid ${accent(b)};border-radius:9px;padding:12px 16px 14px`}>
              <div style="display:flex;align-items:baseline;gap:10px;margin-bottom:10px;flex-wrap:wrap">
                <span style="font-weight:600;font-size:13.5px">${b.title}</span>
                ${b.detail && html`<span style=${`font:11.5px ${MONO};color:#6A6D75`}>${b.detail}</span>`}
              </div>
              <div style="display:flex;gap:24px;flex-wrap:wrap">${b.columns.map(column)}</div>
            </div>`)}
        </div>
      </div>`;
  }

  renderTests(f) {
    const s = this.state; const t = this.testsOf(f); const dirty = this.dirty();
    const specBtn = (fmt, label) => (s.specBusy === f.code + ':' + fmt ? html`<span style="display:inline-flex;align-items:center;gap:7px"><span class="spin"></span>${label}…</span>` : label);
    const audited = f.audit === 'ON' || (f.audit === 'INHERIT' && s.catalog.auditEnabled);
    const upd = (id, fn) => this.setTests(f, x => { const c = x.cases.find(y => y.id === id); if (c) fn(c, x); });
    const runIdx = id => (t.run && t.runCaseIds ? t.runCaseIds.indexOf(id) : -1);
    const enabled = t.cases.filter(c => c.enabled).length;
    const jsonErr = (txt, emptyOk) => (!txt.trim() && emptyOk ? '' : jsonError(txt));
    const chip = (label, color, bg) => html`<span style=${`font:600 10.5px ${MONO};color:${color};background:${bg};padding:2px 7px;border-radius:4px;white-space:nowrap`}>${label}</span>`;
    const verdict = r => (r.passed == null ? chip('RECORDED', '#6A6D75', '#EFEDE6') : r.passed ? chip('PASS', 'oklch(0.4 0.12 155)', 'oklch(0.94 0.05 155)') : chip('FAIL', 'oklch(0.45 0.17 25)', 'oklch(0.94 0.04 25)'));
    const btn = (label, onClick, dark, disabled, title) => html`<button class=${dark ? 'btn-dark' : 'btn-line'} disabled=${disabled} title=${title || ''} onClick=${onClick} style=${`border:1px solid ${dark ? '#17181C' : '#E4E1D8'};background:${dark ? '#17181C' : '#fff'};color:${dark ? '#fff' : '#17181C'};border-radius:7px;padding:7px 12px;cursor:pointer;font-weight:500;font-size:12.5px`}>${label}</button>`;
    const http = m => !m ? '(none)' : (m.method ? m.method + ' ' + m.url : 'HTTP ' + m.status) + '\n' + Object.keys(m.headers || {}).map(k => k + ': ' + m.headers[k]).join('\n') + (m.body ? '\n\n' + m.body : '');
    const pre = (txt, lang = 'http') => html`<pre class="code-dark" style=${`margin:6px 0 0;padding:10px 12px;background:#22242A;color:#E9E7E1;border-radius:7px;font:11px/1.5 ${MONO};white-space:pre-wrap;word-break:break-all;max-height:320px;overflow:auto`}>${hl(txt, lang)}</pre>`;
    const sec = (title, body) => html`<div style="margin-top:12px"><div style=${`font:600 10px ${MONO};letter-spacing:.08em;color:#6A6D75;text-transform:uppercase`}>${title}</div>${body}</div>`;
    const evidence = r => html`
      <div style="padding:4px 14px 14px;border-top:1px solid #EFEDE6">
        ${r.error && html`<div style="margin-top:10px;color:oklch(0.5 0.18 25);font-size:12px">${r.error}</div>`}
        ${sec('1 · Incoming request (client → gateway)', pre(http(r.incomingRequest)))}
        ${sec('2 · Outgoing request (gateway → downstream)', r.downstream.length ? r.downstream.map((d, i) => html`<div style=${`margin-top:6px;font:11px ${MONO};color:#6A6D75`}>call ${i + 1} · ${d.targetSystem}</div>${pre(http(d.request))}`) : html`<div style="margin-top:6px;font-size:12px;color:#9A9CA2">No downstream call was made.</div>`)}
        ${sec('3 · Incoming response (downstream → gateway)', r.downstream.length ? r.downstream.map((d, i) => html`<div style=${`margin-top:6px;font:11px ${MONO};color:#6A6D75`}>call ${i + 1} · ${d.targetSystem} · ${d.durationMs} ms</div>${d.response ? pre(http(d.response)) : html`<div style="font-size:12px;color:oklch(0.5 0.18 25)">No response: ${d.error}</div>`}`) : html`<div style="margin-top:6px;font-size:12px;color:#9A9CA2">No downstream call was made.</div>`)}
        ${sec('4 · Outgoing response (gateway → client)', pre(http(r.outgoingResponse)))}
        ${sec('5 · Audit trail', !r.audit.enabled || !r.audit.transaction ? html`<div style="margin-top:6px;font-size:12px;color:#6A6D75;line-height:1.45">${r.audit.note}</div>` : html`
          ${r.audit.note && html`<div style="margin-top:6px;font-size:12px;color:#6A6D75">${r.audit.note}</div>`}
          ${pre(Object.keys(r.audit.transaction).filter(k => !/payload/.test(k)).map(k => k + ' = ' + r.audit.transaction[k]).join('\n'), 'plain')}
          ${r.audit.steps.length > 0 && pre(r.audit.steps.map(x => [x.step_name, x.target_system, x.http_method, x.url, x.http_status, x.outcome, x.duration_ms + ' ms'].join('  ·  ')).join('\n'), 'plain')}`)}
        ${sec('6 · Logs', r.logs.length ? pre(r.logs.join('\n'), 'log') : html`<div style="margin-top:6px;font-size:12px;color:#9A9CA2">No log line carried this correlation ID.</div>`)}
      </div>`;
    const ta = (c, key, label, emptyOk) => {
      const err = jsonErr(c[key], emptyOk);
      return html`<label style="display:flex;flex-direction:column;gap:4px;min-width:0">
        <span style=${`font:10px ${MONO};letter-spacing:.06em;color:#9A9CA2`}>${label}</span>
        ${this.sqlEditor(c[key], v => upd(c.id, x => { x[key] = v; }), 'json', '', { roOk: true, invalid: !!err, minRows: 2 })}
        ${err && html`<span style=${`font:10.5px ${MONO};color:oklch(0.5 0.18 25)`}>${err}</span>`}
      </label>`;
    };
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:22px 28px 60px">
        <div style="max-width:1100px;margin:0 auto;display:flex;flex-direction:column;gap:14px">
          <div style="display:flex;align-items:flex-end;gap:16px;flex-wrap:wrap">
            <div style="flex:1;min-width:300px">
              <div style="font-size:18px;font-weight:600;letter-spacing:-0.01em">Unit tests</div>
              <div style="margin-top:4px;font-size:12px;color:#6A6D75;line-height:1.45">Cases come from this flow's operation in the API description (Swagger): a happy path, required fields only, missing required fields and, with a request schema, wrong types. Edit them freely. <b>Running them sends real requests</b> through this gateway to the configured downstream systems, then collects each call's messages, audit rows and log lines into a unit test document.</div>
            </div>
            ${btn(t.loading ? 'Generating…' : t.cases.length ? 'Regenerate from Swagger' : 'Generate from Swagger', () => this.generateTests(f), false, dirty || t.loading, dirty ? 'Save & reload first: cases come from the live configuration' : '')}
            ${btn('+ Custom case', () => this.setTests(f, x => { x.cases.push({ id: uid('t'), enabled: true, open: true, name: 'Custom case', description: '', method: f.method, path: f.path.replace(/\{([^}]+)\}/g, '1001'), query: '{}', headers: '{}', body: f.method === 'GET' ? '' : '{}', expected: String(f.successStatus) }); }), false, false)}
            ${btn(t.running ? 'Running…' : 'Run ' + enabled + ' case' + (enabled === 1 ? '' : 's'), () => this.runTests(f), true, this.ro || dirty || t.running || enabled === 0, this.ro ? 'View-only Studio: running tests is disabled' : dirty ? 'Save & reload first: tests run against the live configuration' : '')}
          </div>
          ${this.ro && html`<div style="padding:9px 12px;border:1px solid oklch(0.85 0.08 75);background:oklch(0.97 0.03 85);border-radius:8px;font-size:12px;color:oklch(0.42 0.1 70)">This Studio is <b>view-only</b> (gateway.studio.mode=view-only): you can generate and read cases, but running them is disabled because a run calls the downstream systems.</div>`}
          ${dirty && html`<div style="padding:9px 12px;border:1px solid oklch(0.85 0.08 75);background:oklch(0.97 0.03 85);border-radius:8px;font-size:12px;color:oklch(0.42 0.1 70)">You have unsaved changes. Tests generate from and run against the <b>live</b> configuration, so Save & reload first.</div>`}
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#6A6D75">
            ${audited ? chip('AUDIT TRAIL ON', 'oklch(0.4 0.12 155)', 'oklch(0.94 0.05 155)') : chip('AUDIT TRAIL OFF', '#7A5B12', '#F6EDD5')}
            <span>${audited ? (f.audit === 'ON' ? "The flow's audit_mode is ON" : 'gateway.audit.enabled is true and audit_mode is INHERIT') + ': audit rows go into the document.' : 'No audit rows will be recorded. Set gateway.audit.enabled=true (GATEWAY_AUDIT_ENABLED) or this flow\'s audit_mode to ON, then save & reload.'}</span>
          </div>
          ${t.error && html`<div style="padding:9px 12px;border:1px solid oklch(0.85 0.06 25);background:oklch(0.97 0.02 25);border-radius:8px;font-size:12px;color:oklch(0.45 0.17 25)">${t.error}</div>`}

          ${html`<div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:14px 16px;background:#fff;border:1px solid #E4E1D8;border-radius:10px">
            <span style="font-weight:600">API specification</span>
            <span style="flex:1;min-width:200px;font-size:12px;color:#6A6D75">This endpoint's spec document from the same API description (Swagger): URL, parameters, request and response fields with type and mandatory, examples and errors.</span>
            ${btn(specBtn('docx', 'Word'), () => this.downloadFlowSpec(f.code, 'docx'), true, dirty || !!s.specBusy, dirty ? 'Save & reload first: the spec comes from the live configuration' : '')}
            ${btn(specBtn('pdf', 'PDF'), () => this.downloadFlowSpec(f.code, 'pdf'), true, dirty || !!s.specBusy, dirty ? 'Save & reload first: the spec comes from the live configuration' : '')}
            ${btn(specBtn('md', 'Markdown'), () => this.downloadFlowSpec(f.code, 'md'), false, dirty || !!s.specBusy, dirty ? 'Save & reload first: the spec comes from the live configuration' : '')}
          </div>`}
          ${t.run && html`
            <div style="background:#fff;border:1px solid #E4E1D8;border-radius:10px;padding:14px 16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
              <span style="font-weight:600">Last run</span>
              ${chip(t.run.passed + ' PASSED', 'oklch(0.4 0.12 155)', 'oklch(0.94 0.05 155)')}
              ${t.run.failed > 0 && chip(t.run.failed + ' FAILED', 'oklch(0.45 0.17 25)', 'oklch(0.94 0.04 25)')}
              ${t.run.unverified > 0 && chip(t.run.unverified + ' RECORDED', '#6A6D75', '#EFEDE6')}
              <span style=${`font:11px ${MONO};color:#9A9CA2`}>${t.run.executedAt}</span>
              <span style="flex:1"></span>
              <label style="display:flex;align-items:center;gap:5px;font-size:12px"><input type="checkbox" checked=${t.opts.audit} onChange=${e => { const v = e.currentTarget.checked; this.setTests(f, x => { x.opts.audit = v; }); }}/>audit trail</label>
              <label style="display:flex;align-items:center;gap:5px;font-size:12px"><input type="checkbox" checked=${t.opts.logs} onChange=${e => { const v = e.currentTarget.checked; this.setTests(f, x => { x.opts.logs = v; }); }}/>logs</label>
              <span style="font-size:12px;color:#6A6D75">Download</span>
              ${btn('Word', () => this.downloadReport(f, 'docx'), true)}
              ${btn('PDF', () => this.downloadReport(f, 'pdf'), true)}
              ${btn('Markdown', () => this.downloadReport(f, 'md'), false)}
            </div>`}

          ${t.cases.length === 0 && !t.loading && html`<div style="padding:26px;border:1.5px dashed #C9C6BC;border-radius:10px;color:#6A6D75;text-align:center;font-size:12.5px">No cases yet. <b>Generate from Swagger</b> to start from the flow's documented parameters and body.</div>`}
          ${t.cases.map(c => {
            const i = runIdx(c.id); const r = i >= 0 ? t.run.results[i] : null;
            return html`
            <div style=${`background:#fff;border:1px solid ${r && r.passed === false ? 'oklch(0.85 0.06 25)' : '#E4E1D8'};border-radius:10px;opacity:${c.enabled ? 1 : 0.6}`}>
              <div style="display:flex;align-items:center;gap:10px;padding:10px 14px;flex-wrap:wrap">
                <input type="checkbox" checked=${c.enabled} onChange=${e => { const v = e.currentTarget.checked; upd(c.id, x => { x.enabled = v; }); }} title="include in the run"/>
                <input class="inp inp-ghost" value=${c.name} onInput=${e => { const v = e.currentTarget.value; upd(c.id, x => { x.name = v; }); }} style="flex:1;min-width:220px;height:30px;border:1px solid transparent;border-radius:6px;padding:0 8px;font-weight:600;background:transparent"/>
                <span style=${`font:600 10px ${MONO};color:#fff;background:${MC[c.method] || '#555'};padding:2px 6px;border-radius:4px`}>${c.method}</span>
                <span style=${`font:11.5px ${MONO};color:#3E4047`}>${s.catalog.apiBasePath}${c.path}</span>
                <label style=${`display:flex;align-items:center;gap:5px;font:11px ${MONO};color:#9A9CA2`}>expect<input class="inp" value=${c.expected} onInput=${e => { const v = e.currentTarget.value.replace(/\D/g, ''); upd(c.id, x => { x.expected = v; }); }} placeholder="any" style=${inputStyle(26, 11.5) + ';width:56px'}/></label>
                ${r && html`<span style=${`font:11px ${MONO};color:#6A6D75`}>got ${r.outgoingResponse ? r.outgoingResponse.status : '-'}</span>`}
                ${r && verdict(r)}
                <button class="btn-line" onClick=${() => upd(c.id, x => { x.open = !x.open; })} style="border:1px solid #E4E1D8;background:#FAF9F6;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:12px">${c.open ? 'Hide request' : 'Edit request'}</button>
                ${r && html`<button class="btn-line" onClick=${() => this.setTests(f, x => { x.openResult = x.openResult === c.id ? null : c.id; })} style="border:1px solid #E4E1D8;background:#FAF9F6;border-radius:6px;padding:4px 9px;cursor:pointer;font-size:12px">${t.openResult === c.id ? 'Hide evidence' : 'Evidence'}</button>`}
                <button class="del" onClick=${() => this.ask(`Delete test case ${c.name || '(unnamed)'}?`, `${c.method} ${s.catalog.apiBasePath}${c.path} is removed from this flow's test list, with its last result.`, () => this.setTests(f, x => { x.cases = x.cases.filter(y => y.id !== c.id); }))} style="border:0;background:none;color:#ADA99E;cursor:pointer;font-size:15px;padding:0 4px">×</button>
              </div>
              ${c.description && !c.open && html`<div style="padding:0 14px 10px 40px;font-size:12px;color:#6A6D75">${c.description}</div>`}
              ${c.open && html`
                <div style="padding:4px 14px 14px;border-top:1px solid #EFEDE6;display:flex;flex-direction:column;gap:10px">
                  <input class="inp" value=${c.description} onInput=${e => { const v = e.currentTarget.value; upd(c.id, x => { x.description = v; }); }} placeholder="description (goes into the document)" style=${inputStyle(30, 12) + ';margin-top:10px'}/>
                  <div style="display:grid;grid-template-columns:110px 1fr;gap:8px">
                    <select class="inp" value=${c.method} onChange=${e => { const v = e.currentTarget.value; upd(c.id, x => { x.method = v; }); }} style=${inputStyle(30, 12)}>${METHODS.map(m => html`<option value=${m}>${m}</option>`)}</select>
                    <input class="inp" value=${c.path} onInput=${e => { const v = e.currentTarget.value; upd(c.id, x => { x.path = v; }); }} placeholder="/v1/accounts/1001 (after ${s.catalog.apiBasePath})" style=${inputStyle(30, 12)}/>
                  </div>
                  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                    ${ta(c, 'query', 'QUERY PARAMETERS (JSON object)', true)}
                    ${ta(c, 'headers', 'HEADERS (JSON object)', true)}
                  </div>
                  ${ta(c, 'body', 'BODY (JSON; empty = no body)', true)}
                </div>`}
              ${r && t.openResult === c.id && evidence(r)}
            </div>`;
          })}
        </div>
      </div>`;
  }

  renderRows(f) {
    const s = this.state;
    const used = [...new Set([...f.steps.flatMap(x => x.rules), ...f.response, ...(f.responses || []).flatMap(x => x.rules)].map(r => r.lookup).filter(Boolean))].filter(c => s.cfg.lookups[c]).map(c => [c, s.cfg.lookups[c]]);
    const sql = flowSql(f, used);
    const ruleCount = f.steps.reduce((a, x) => a + x.rules.length, 0) + f.response.length;
    const counts = [{ n: 1, t: 'gw_flow' }, { n: f.steps.length, t: 'gw_flow_step' }, { n: ruleCount, t: 'gw_mapping_rule' }];
    const copy = () => { try { navigator.clipboard.writeText(sql); } catch (e) { /* no clipboard */ } this.setState({ copied: true }); setTimeout(() => this.setState({ copied: false }), 1500); };
    return html`
      <div style="flex:1;min-height:0;overflow:auto;padding:22px 28px 60px">
        <div style="max-width:980px;display:flex;flex-direction:column;gap:14px">
          <div style="display:flex;align-items:flex-end;gap:16px">
            <div style="flex:1">
              <div style="font-size:18px;font-weight:600;letter-spacing:-0.01em">Generated rows</div>
              <div style="margin-top:4px;font-size:12px;color:#6A6D75;line-height:1.45">Save & reload writes this flow straight into this gateway's database. To promote it to another environment, commit these INSERTs as a Liquibase changeset, then reload there.</div>
            </div>
            <button class="btn-dark" onClick=${copy} style="border:1px solid #17181C;background:#17181C;color:#fff;border-radius:7px;padding:8px 14px;cursor:pointer;font-weight:500">${s.copied ? 'Copied' : 'Copy SQL'}</button>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            ${counts.map(c => html`<div style="display:flex;align-items:baseline;gap:6px;padding:7px 11px;background:#fff;border:1px solid #E4E1D8;border-radius:7px"><span style=${`font:600 15px ${MONO}`}>${c.n}</span><span style=${`font:11.5px ${MONO};color:#6A6D75`}>${c.t}</span></div>`)}
          </div>
          <pre class="code-light" style=${`margin:0;padding:18px 20px;background:#fff;border:1px solid #E4E1D8;border-radius:9px;font:12px/1.6 ${MONO};white-space:pre-wrap;color:#2B2D33`}>${hl(sql, 'sql')}</pre>
        </div>
      </div>`;
  }
}

/** The allowed target types, plus the rule's own when it is not one of them (so the select shows the truth). */
function withType(types, t) { return t && !types.includes(t) ? [...types, t] : types; }

render(html`<${App} />`, document.getElementById('app'));
